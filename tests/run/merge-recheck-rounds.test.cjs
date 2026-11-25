'use strict';
// A task that landed inside another task's merge (S, sharing T's tree) has its own check on every later merged head. When a later merge (X) breaks it:
// a merge the plan made sends the fix round to X, the task listed last, and the orchestrator is woken at the cap; a merge made by hand leaves a red head
// that a repair cut from the run's branch may build on, whichever of the tasks on that head it names, S (the one that reads failed) included.
require('../helpers/tmp.cjs');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { planOf } = require('../../src/run/policy-exec.cjs');
const slow = guarded(require('node:test').test);

// Each command appends its tag to a counter file; with `needKeep` it fails when base/keep.txt is gone.
const cmd = (counter, tag, needKeep) => ({ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, ${JSON.stringify(tag)} + '\\n'); process.exit(${needKeep ? "require('fs').existsSync('base/keep.txt') ? 0 : 1" : '0'})`], timeout_ms: 20000 });
const PLAN = { ...M.PLAN, review: { worker: 'rv2' } };

// T (no plan) is merged by the orchestrator with S inside it, green. X removes base/keep.txt, done; who merges it is the test's.
async function scene(e, { sPlan = null, xPlan = null }) {
  const counter = path.join(e.dir, 'counter.txt').split('\\').join('/');
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await e.worker('rv2');
  const t = await e.orch.task.create({ spec: 'write t.txt', acceptance: { commands: [cmd(counter, 'T', false)] } });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 't.txt', 't\n'); commit(wt, 't');
  assert.strictEqual((await M.handBack(e, 'builder-t', t, undefined, wt)).state, 'done');
  const s = await e.orch.task.create({ spec: 'write s.txt', acceptance: { commands: [cmd(counter, 'S', true)] }, tree_of: t.id, depends_on: [t.id], ...(sPlan ? { policy: sPlan } : {}) });
  write(wt, 's.txt', 's\n'); commit(wt, 's');
  assert.strictEqual((await M.handBack(e, 'builder-s', s, undefined, wt)).state, 'done');
  if (sPlan) await M.reviewed(e, s, 'rs', 'holds', { judge: 'rv' });
  const first = await e.orch.integration.merge({ task_ids: [t.id] });
  assert.strictEqual(first.passed, true);
  assert.ok(first.merged.find((m) => m.task_id === t.id).covers.includes(s.id), 'S landed inside T\'s merge');
  let x = await e.orch.task.create({ spec: 'x', acceptance: { commands: [cmd(counter, 'X', false)] }, ...(xPlan ? { policy: xPlan } : {}) });
  x = await e.op.task.worktreeCreate({ task_id: x.id, repo });
  fs.rmSync(path.join(x.worktree.path, 'base/keep.txt')); commit(x.worktree.path, 'x removes keep');
  assert.strictEqual((await M.handBack(e, 'builder-x', x, undefined, x.worktree.path)).state, 'done');
  return { counter, repo, t, s, x };
}
const failingIds = (r) => r.checks.filter((c) => c.passed === false).map((c) => c.task_ids);

slow('a covered task\'s check failing on a merge the plan made: the fix round goes to the task listed last, and the cap wakes the orchestrator', async () => {
  const e = await M.env({ label: 'recheck-rounds' });
  try {
    const { s, x } = await scene(e, { xPlan: PLAN });
    await M.reviewed(e, x, 'rx', 'holds', { judge: 'rv' });
    const seen = new Set(), repaired = [], wakes = [];
    for (let i = 0; i < 16 && !wakes.some((w) => w.exception === 'E2' || w.exception === 'E8'); i++) {
      await e.tick();
      wakes.push(...await e.poll());
      // Each fix handed out is handed back without bringing base/keep.txt back, so the head stays red up to the cap.
      for (const f of M.fixesOf(e, x.id)) {
        if (seen.has(f.id)) continue;
        const row = (await M.rowsOf(e)).find((z) => z.id === f.id);
        const l = M.leaseOf(e, f.id);
        if (row.state === 'cancelled' || !l) continue;
        seen.add(f.id);
        repaired.push({ repairs: row.repairs, tree: row.worktree.path, holder: l.holder });
        write(row.worktree.path, `fix${seen.size}.txt`, 'f\n'); commit(row.worktree.path, `fix ${seen.size}`);
        await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: `f${seen.size}` } });
        await e.h.task.evaluate({ task_id: f.id, worktree: row.worktree.path, trigger: 'release' });
      }
    }
    const red = (await e.h.integration.list({})).integrations.find((r) => r.task_ids.includes(x.id) && r.passed === false);
    assert.ok(red, 'the merge of X reads failed');
    assert.deepStrictEqual(failingIds(red), [[s.id]], 'the failing check is S\'s own');
    assert.ok(repaired.length > 0, 'a fix round was made');
    assert.deepStrictEqual([repaired[0].repairs, repaired[0].holder, repaired[0].tree], [x.id, 'builder-x', x.worktree.path], 'X\'s builder gets it, in X\'s tree');
    const e2 = wakes.find((w) => w.exception === 'E2');
    assert.ok(e2, `the cap is reached and the orchestrator is woken: ${JSON.stringify(wakes.map((w) => w.text))}`);
    assert.strictEqual(e2.task_id, x.id);
    assert.ok(/Fix cap \d\/\d; integration checks failed/.test(e2.text) && e2.text.includes('Halted.'), e2.text);
  } finally { await e.close(); }
});

slow('a red head made by hand whose failing check is a covered task\'s: a repair that depends on that task is not held, nor one that names the others or nothing', async () => {
  const e = await M.env({ label: 'recheck-repair' });
  try {
    const { counter, repo, t, s, x } = await scene(e, { sPlan: PLAN });
    const r = await e.orch.integration.merge({ task_ids: [x.id] });
    assert.strictEqual(r.passed, false);
    assert.deepStrictEqual(failingIds(r), [[s.id]], 'the failing check is S\'s own');
    const BUILD = { ...M.PLAN, build: { spawn: { agent_type: 'coder' } } };
    const reps = {};
    for (const [label, deps] of [['none', []], ['S', [s.id]], ['X', [x.id]], ['T', [t.id]]]) {
      const rep = await e.orch.task.create({ spec: `repair ${label}`, acceptance: { commands: [cmd(counter, 'R', false)] }, depends_on: deps, policy: BUILD });
      await e.op.task.worktreeCreate({ task_id: rep.id, repo, base: `belay/integrate/${M.RUN}` });
      reps[label] = rep.id;
    }
    const tasks = await M.rowsOf(e);
    const byId = new Map(tasks.map((z) => [z.id, z]));
    const ints = (await e.h.integration.list({})).integrations;
    const rf = RF.ctxOf({ runId: M.RUN, now: Date.now(), tasks, steps: (await e.h.policy.list({})).rows, failures: [], caps: RF.capsOf(null), integrations: ints });
    const red = RF.redOf(rf, (z) => planOf(z, byId));
    assert.strictEqual(red, null, 'no plan carries this red: the orchestrator made the merge');
    assert.deepStrictEqual(['T', 'S', 'X'].map((n) => byId.get({ T: t.id, S: s.id, X: x.id }[n]).integration.passed), [true, false, true], 'S alone reads failed on the head');
    assert.strictEqual(RF.blamedOf(rf), s.id, 'the task whose check failed is the one blamed');
    const ctx = { byId, built: new Map(), ints: new Map(ints.map((i) => [i.id, i])), runId: M.RUN, repairsHead: BG.repairsHeadOf({ runId: M.RUN, byId, rf, red, RF }) };
    const gate = (label) => { const b = BG.buildBlock(byId.get(reps[label]), BUILD, ctx); return b ? b.code : 'open'; };
    assert.strictEqual(gate('S'), 'open', 'the repair that names the failed task builds');
    assert.deepStrictEqual([gate('none'), gate('X'), gate('T')], ['open', 'open', 'open'], 'the other repairs are open as before');
    // An ordinary dependent of S, not cut from the run's branch, still waits for a green head.
    const dep = await e.orch.task.create({ spec: 'next', acceptance: { commands: [cmd(counter, 'N', false)] }, depends_on: [s.id], policy: BUILD });
    const b = BG.buildBlock({ ...dep, depends_on: [s.id] }, BUILD, ctx);
    assert.strictEqual(b && b.code, 'dep_checks_failed');
  } finally { await e.close(); }
});
