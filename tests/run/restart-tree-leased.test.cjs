'use strict';
require('../helpers/tmp.cjs');
// restart-tree-leased.test.cjs -- a worker relaunched after its death released its lease is not granted the lease back while another worker holds a work
// lease in the task's tree (core: reason `tree_leased`). The run side treats that like a lost lease: the record drops the task, the first text tells the worker
// it holds no lease and names the holder and the tree, and the restart receipt's `lease` field carries the same, so the orchestrator learns of it as it
// learns of a lost lease. Real core, no process.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const { deadPid } = require('../core/helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RS = require('../../src/run/restart.cjs');
const LT = require('../../src/run/lost-tasks.cjs');
const test = guarded(nodeTest);

test('a relaunch refused its lease back for the tree: the record drops the task, the worker is told who holds the tree, the receipt says so', async () => {
  const e = await M.env({ label: 'restart-tree-leased' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const w = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, files_owned: ['w.txt'] });
    const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
    const homeA = `${e.dir}/home-a`, homeX = `${e.dir}/home-x`; fs.mkdirSync(homeA, { recursive: true }); fs.mkdirSync(homeX, { recursive: true });
    await e.worker('a', homeA); await e.worker('x', homeX);
    const s = await e.orch.task.create({ spec: 's', acceptance: M.PASS, tree_of: w.id, files_owned: ['s.txt'] });
    const la = await e.orch.task.assign({ task_id: s.id, worker_id: 'a' });
    await e.orch.worker.write({ id: 'a', state: 'dead', pid: deadPid(), exited_at: Date.now(), death_established_by: 'exit-event' });
    const y = await e.orch.task.create({ spec: 'y', acceptance: M.PASS, tree_of: w.id, files_owned: ['y.txt'] });
    const gx = await e.orch.task.assign({ task_id: y.id, worker_id: 'x' });
    await e.orch.worker.write({ id: 'a', state: 'starting', pid: null, session_id: 's-a', worktree: homeA });

    const rec = { id: 'a', taskId: s.id, substrate: 'claude-code', worktree: homeA };
    const hold = await RS.holdForLaunch(rec, e.orch);
    assert.strictEqual(hold.held, false);
    assert.strictEqual(hold.reason, 'tree_leased');
    assert.strictEqual(rec.taskId, null, 'the record no longer names the task it holds no lease on');
    const note = RS.leaseNote(hold);
    assert.ok(note.includes('x') && note.includes(wt) && note.includes(la.new_lease.id) && note.includes(gx.new_lease.id) && /hold no lease/.test(note), note);
    const field = RS.leaseField(hold).lease;
    assert.ok(field, 'the receipt carries a lease field');
    assert.strictEqual(field.regranted, false);
    assert.strictEqual(field.current_holder, 'x');
    assert.strictEqual(field.tree_leased, true);
    assert.match(field.note, /tree is leased to x/);
    LT.stated(rec); // the text reached the worker
    assert.strictEqual(LT.toldAndHoldsNothing(rec), true, 'told it lost the task and holding nothing, it is never told to continue it');
  } finally { await e.close(); }
});
