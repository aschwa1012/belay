'use strict';
require('../helpers/tmp.cjs');
// death-regrant-tree-lease.test.cjs -- a lease released by its holder's death is granted back at a relaunch (task.ensureHold), but not while
// another worker holds a work lease in the same tree: a tree has one work lease at a time, and a grant-back is a grant. Real core, no process.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo } = require('./worktree-helpers.cjs');
const { deadPid } = require('./helpers.cjs');
const M = require('../run/policy-matrix-env.cjs');
const TH = require('../../src/core/tree-holder.cjs');
const test = guarded(nodeTest);

test('a holder dies, a second worker takes the tree, the first is relaunched: ensureHold does not grant its lease back', async () => {
  const e = await M.env({ label: 'death-regrant-tree' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const w = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, files_owned: ['w.txt'] });
    const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
    const homeA = `${e.dir}/home-a`, homeX = `${e.dir}/home-x`;
    fs.mkdirSync(homeA, { recursive: true }); fs.mkdirSync(homeX, { recursive: true });
    await e.worker('a', homeA); await e.worker('x', homeX);
    const s = await e.orch.task.create({ spec: 's', acceptance: M.PASS, tree_of: w.id, files_owned: ['s.txt'] });
    const la = await e.orch.task.assign({ task_id: s.id, worker_id: 'a' });
    await e.orch.worker.write({ id: 'a', state: 'dead', pid: deadPid(), exited_at: Date.now(), death_established_by: 'exit-event' });
    const y = await e.orch.task.create({ spec: 'y', acceptance: M.PASS, tree_of: w.id, files_owned: ['y.txt'] });
    assert.strictEqual((await e.orch.task.assign({ task_id: y.id, worker_id: 'x' })).new_lease.holder, 'x', 'x took the tree after a died');
    await e.orch.worker.write({ id: 'a', state: 'starting', pid: null, session_id: 's-a', worktree: homeA });
    const r = await e.orch.task.ensureHold({ task_id: s.id, worker_id: 'a' });
    assert.strictEqual(r.held, false);
    assert.strictEqual(r.reason, 'tree_leased');
    assert.strictEqual(r.holder, 'x');
    assert.strictEqual(r.lease_id, la.new_lease.id);
    await e.orch.worker.write({ id: 'a', state: 'running', pid: process.pid });
    const holders = TH.leaseHolders(e.orch.owner.engine, wt).map((h) => h.holder);
    assert.deepStrictEqual(holders, ['x'], 'one work lease in the tree');
    // Nothing was written: the task is still open and released, and the grant-back is still possible once x is gone.
    assert.strictEqual((await e.orch.task.get({ task_id: s.id })).state, 'open');
  } finally { await e.close(); }
});
