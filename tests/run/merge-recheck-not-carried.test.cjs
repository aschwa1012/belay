'use strict';
// A merged task whose branch was judged again (a same-tree follow-up done on it) is not carried as landed by the next merge,
// but its merged commit is on that head: its acceptance commands still run there, and a failure fails the merge.
require('../helpers/tmp.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const slow = guarded(test);

// Each command appends its tag to a counter file; with `needKeep` it fails when base/keep.txt is gone.
const cmd = (counter, tag, needKeep) => ({ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, ${JSON.stringify(tag)} + '\\n'); process.exit(${needKeep ? "require('fs').existsSync('base/keep.txt') ? 0 : 1" : '0'})`], timeout_ms: 20000 });
const ran = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'add a test' }];

// W merges under the plan, its same-tree follow-up U is judged done on W's branch, then the orchestrator merges X.
async function scene(e, { xRemovesKeep }) {
  const counter = path.join(e.dir, 'counter.txt').split('\\').join('/');
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
  const PLAN = { ...M.PLAN, review: { worker: 'rv2' }, follow_up: 'plan' };
  await e.worker('rv2'); await e.worker('rv');
  const w = await e.orch.task.create({ spec: 'write w.txt', acceptance: { commands: [cmd(counter, 'W', true)] }, policy: PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  write(wt, 'w.txt', 'w\n'); commit(wt, 'w');
  assert.strictEqual((await M.handBack(e, 'builder-1', w, undefined, wt)).state, 'done');
  await M.reviewed(e, w, 'r', 'holds', { findings: SHOULD, judge: 'rv' });
  assert.deepStrictEqual((await e.tick()).steps.map((s) => [s.step, s.outcome]), [['integrate', 'done']]);
  assert.deepStrictEqual((await e.tick()).steps.map((s) => [s.step, s.outcome]), [['follow_up', 'done']]);
  const u = e.raw("SELECT row_ref FROM policy_step WHERE step = 'follow_up' ORDER BY seq DESC LIMIT 1")[0].row_ref.replace('task:', '');
  write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up');
  const l = M.leaseOf(e, u);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: u, worktree: wt, trigger: 'release' })).state, 'done');
  let x = await e.orch.task.create({ spec: 'x', acceptance: { commands: [cmd(counter, 'X', false)] } });
  x = await e.op.task.worktreeCreate({ task_id: x.id, repo });
  if (xRemovesKeep) fs.rmSync(path.join(x.worktree.path, 'base/keep.txt')); else write(x.worktree.path, 'x.txt', 'x\n');
  commit(x.worktree.path, 'x');
  assert.strictEqual((await M.handBack(e, 'bx', x, undefined, x.worktree.path)).state, 'done');
  fs.writeFileSync(counter, '');
  const rx = await e.orch.integration.merge({ task_ids: [x.id] });
  return { counter, w, u, x, rx };
}

slow('a merged task whose branch was judged again has its check re-run by the next merge, and its failure fails that merge', async () => {
  const e = await M.env({ label: 'recheck-red' });
  try {
    const { counter, w, x, rx } = await scene(e, { xRemovesKeep: true });
    assert.deepStrictEqual((rx.not_carried || []).map((n) => n.task_id), [w.id], 'W is still answered as not carried');
    assert.deepStrictEqual(ran(counter).sort(), ['W', 'X'], 'both commands ran on the merged head');
    const wc = rx.checks.find((c) => c.task_ids.includes(w.id));
    assert.ok(wc, 'a check on the row names W');
    assert.strictEqual(wc.passed, false);
    assert.strictEqual(rx.passed, false, 'the merged head does not read passed while W\'s command fails on it');
    assert.strictEqual(rx.state, 'evaluated');
    assert.deepStrictEqual(rx.task_ids, [x.id], 'W is not recorded as landed by this call');
    assert.deepStrictEqual(rx.merged.map((m) => m.task_id), [x.id]);
  } finally { await e.close(); }
});

slow('the re-run of a not-carried task that passes leaves the merge passed', async () => {
  const e = await M.env({ label: 'recheck-green' });
  try {
    const { counter, w, x, rx } = await scene(e, { xRemovesKeep: false });
    assert.deepStrictEqual(ran(counter).sort(), ['W', 'X']);
    assert.strictEqual(rx.passed, true);
    assert.deepStrictEqual(rx.task_ids, [x.id]);
    assert.deepStrictEqual(rx.checks.map((c) => c.task_ids).sort(), [[w.id], [x.id]].sort());
  } finally { await e.close(); }
});
