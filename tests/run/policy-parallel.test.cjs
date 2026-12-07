'use strict';
require('../helpers/tmp.cjs');
// policy-parallel.test.cjs — parallel work that touches the same files, end to end through the real core and the policy executor, with a
// fake spawn that makes a worker in the tree it is given. Independent tasks (no depends_on) that own the same paths are created in one call,
// all start building in one pass, and merge one after another; a later merge's conflict goes back to its builder as a conflict round.
// And a ready build starts while another task's integrate step (its merge and checks) is still running.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { env, tasksNow, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const FILES = ['src/shared'];
const holderOf = async (e, id) => ((await e.h.task.get({ task_id: id })).lease || {}).holder;

// The fake spawn the manager's stands in for: a worker row in the tree it is given, the task assigned to it under the step's claim.
const spawnFor = (e, log) => (stepCore) => async (a) => {
  const id = a.worker_id || `bld-${a.task_id}`;
  await e.worker(id, a.worktree);
  await stepCore.task.assign({ task_id: a.task_id, worker_id: id });
  if (log) log.push(['spawn', a.task_id]);
  return { id };
};
// The builder writes `body` into src/shared/f.txt in its tree, hands back, and belay's release evaluation judges the task done.
async function buildDone(e, taskId, body) {
  const t = await e.h.task.get({ task_id: taskId });
  const holder = t.lease.holder;
  write(t.worktree.path, 'src/shared/f.txt', body); commit(t.worktree.path, `task ${taskId}`);
  const w = await e.worker(holder);
  await w.lease.release({ lease_id: t.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: taskId, trigger: 'release' })).state, 'done');
  return holder;
}
// A refuter judges the work held, so the plan's integrate step is due.
async function holds(e, taskId) {
  const review = await e.orch.task.create({ spec: `review ${taskId}`, depends_on: [taskId], acceptance: { verdict: true } });
  const w = await e.worker(`judge-${taskId}`);
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: `judge-${taskId}` });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await e.h.task.evaluate({ task_id: review.id, worktree: e.dir, trigger: 'release' });
}
const pairs = (out) => out.steps.map((s) => [s.task_id, s.step, s.outcome]);

for (const n of [2, 3]) {
  test(`${n} independent tasks that own the same files are created in one call, all start building in one pass, merge one after another, and each later conflict goes back to its builder`, async () => {
    const e = await env(`parallel-${n}`);
    try {
      const repo = makeRepo(e.dir);
      await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
      const ids = Array.from({ length: n }, (_, i) => `p${i + 1}`);
      const made = await e.orch.task.create({ tasks: ids.map((id) => ({ id, spec: `work ${id}`, acceptance: PASS, files_owned: FILES, policy: PLAN })) });
      assert.deepStrictEqual((made.tasks || made).map((t) => t.id), ids, 'every task is accepted');
      const x = e.exec({ spawnFor: spawnFor(e) });
      assert.deepStrictEqual(pairs(await x.tick()), ids.map((id) => [id, 'build', 'done']), 'every build starts in the first pass');
      const trees = (await tasksNow(e)).filter((t) => ids.includes(t.id)).map((t) => t.worktree.path);
      assert.strictEqual(new Set(trees).size, n, 'each builder has its own tree');
      const builders = {};
      for (const id of ids) { builders[id] = await buildDone(e, id, `from ${id}\n`); await holds(e, id); }
      const out = await x.tick();
      assert.deepStrictEqual(pairs(out).filter((p) => p[1] === 'integrate'), [['p1', 'integrate', 'done'], ['p2', 'integrate', 'done'], ...(n === 3 ? [['p3', 'integrate', 'skipped']] : [])], 'every merge due is one call, which stops at the first conflict: the work after it waits for the next call');
      const first = e.raw("SELECT id, state FROM integration WHERE seq IN (SELECT MAX(seq) FROM integration GROUP BY id) ORDER BY seq");
      assert.deepStrictEqual(first.map((r) => r.state), ['conflict'], 'one call: p1 lands and p2 conflicts on the same lines');
      const fixes = [];
      for (let i = 0; i < 3 && fixes.length < n - 1; i++) fixes.push(...pairs(await x.tick()).filter((p) => p[1] === 'fix_conflict')); // p3 conflicts in the next call
      assert.deepStrictEqual(fixes, ids.slice(1).map((id) => [id, 'fix_conflict', 'done']), 'each conflict is a round for its own builder');
      for (const id of ids.slice(1)) {
        const fix = e.raw('SELECT DISTINCT id FROM task WHERE repairs = ?', id);
        assert.strictEqual(fix.length, 1, `${id} has its conflict fix`);
        assert.strictEqual(await holderOf(e, fix[0].id), builders[id], 'handed to the builder of that task');
      }
    } finally { await e.close(); }
  });
}

test('a ready build starts while another task\'s integrate step (its merge and checks) is still running', async () => {
  const e = await env('parallel-overlap');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.task.create({ id: 'm1', spec: 'merging', acceptance: PASS, files_owned: FILES, policy: PLAN });
    const log = [];
    const x0 = e.exec({ spawnFor: spawnFor(e) });
    await x0.tick(); await buildDone(e, 'm1', 'm1\n'); await holds(e, 'm1');
    await e.orch.task.create({ id: 'b2', spec: 'ready', acceptance: PASS, files_owned: FILES, policy: PLAN });
    // The merge stalls on a gate; the gate opens when the other build has started, or after a bound (the base never starts it first).
    let open; const gate = new Promise((r) => { open = r; });
    const bound = setTimeout(open, 8000); if (bound.unref) bound.unref();
    const core = { ...e.h, policyAs: (seq) => { const v = e.h.policyAs(seq); return { ...v, integration: { ...v.integration, merge: async (a) => { log.push(['merge-start']); await gate; const r = await v.integration.merge(a); log.push(['merge-end']); return r; } } }; } };
    const logged = (stepCore) => async (a) => { const r = await spawnFor(e)(stepCore)(a); log.push(['build-started', a.task_id]); open(); return r; };
    const x = e.exec({ spawnFor: logged }, core);
    const out = await x.tick();
    clearTimeout(bound);
    assert.deepStrictEqual(log.map((l) => l.join(':')), ['merge-start', 'build-started:b2', 'merge-end'], 'the build started while the merge was running');
    assert.deepStrictEqual(pairs(out).sort(), [['b2', 'build', 'done'], ['m1', 'integrate', 'done']]);
  } finally { await e.close(); }
});
