'use strict';
require('../helpers/tmp.cjs');
// policy-wire-stale.test.cjs — the adapter's own wiring (policy-wire.cjs) hands the executor the store owner's identity, so a merging row
// left by a reused pid is judged from that identity (no process snapshot) and the plan's integrate goes on and closes the row.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, workDone, wired, stepRows } = require('./policy-review-env.cjs');
const rows = require('../../src/core/rows.cjs');

const test = guarded(nodeTest);

async function holds(e, taskId) {
  const review = await e.orch.task.create({ spec: `review ${taskId}`, depends_on: [taskId], acceptance: { verdict: true } });
  const w = await e.worker(`judge-${taskId}`);
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: `judge-${taskId}` });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await e.h.task.evaluate({ task_id: review.id, worktree: e.dir, trigger: 'release' });
}

test('through policy-wire: the executor asks the core for the store owner, and a merging row of a reused pid does not hold the integrate', async () => {
  const e = await env('wire-stale');
  try {
    const { work } = await workDone(e, { integrate: 'on_hold', fix: 'builder' });
    await holds(e, work.id);
    const tree = (await e.h.task.get({ task_id: work.id })).worktree;
    const last = { repo: tree.repo, worktree: tree.path, head_sha: tree.base_sha };
    // a merging row whose pid runs (this process) but whose recorded creation time is another: the pid was reused
    rows.append(e.orch.owner.engine.store, 'integration', { id: 'reused-wire', run_id: 'test-run', repo: last.repo, into_branch: 'belay/integrate/test-run', worktree: last.worktree, created_worktree: 0, base_sha: last.head_sha, head_sha: last.head_sha, task_ids: ['zz'], merged: [], conflict: null, error: null, checks: null, passed: null, junctions: null, removed_at: null, owner_pid: process.pid, owner_boot: 1, state: 'merging' }, 'test', Date.now());
    let asked = 0;
    const real = e.orch.ownerInfo.bind(e.orch);
    e.orch.ownerInfo = () => { asked += 1; return { ...real(), created: 4242 }; }; // the owner's creation time, as the lock records it
    const m = e.manager();
    await wired(e, m).tick();
    assert.ok(asked >= 1, 'the wiring passed the core\'s ownerInfo to the executor');
    assert.deepStrictEqual(stepRows(e).map((s) => [s.step, s.outcome]), [['integrate', 'done']], 'the stale row did not hold the integrate');
    assert.strictEqual(e.raw("SELECT state FROM integration WHERE id = 'reused-wire' ORDER BY seq DESC LIMIT 1")[0].state, 'abandoned');
  } finally { await e.close(); }
});
