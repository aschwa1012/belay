'use strict';
require('../helpers/tmp.cjs');
// handback-commit-task-tree.test.cjs — belay's commit for a Codex worker is made in the TASK's tree. A Codex worker still runs in its tree, so a worker
// folder that is not the task's tree is refused (its changes are elsewhere: committing the task's tree would commit nothing of the worker's, or someone
// else's work); a row with no folder, and a folder spelled differently but the same, commit in the task's tree.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo, write, git } = require('../core/worktree-helpers.cjs');
const HC = require('../../src/run/handback-commit.cjs');
const { env, PASS } = require('./policy-review-env.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { openCore } = require('../../src/core/index.cjs');

const test = guarded(nodeTest);

async function released(label) {
  const e = await env(label);
  const repo = makeRepo(e.dir);
  const t = await e.orch.task.create({ spec: 'edit', acceptance: PASS, policy: null });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  await e.orch.worker.write({ id: 'cx1', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx1', last_event_at: Date.now(), worktree: wt.path });
  const c = await openCore({ dataDir: `${e.dir}/data`, caller: callerFor('worker', { worker_id: 'cx1' }), embed: false });
  e.workers.set('cx1', c);
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'cx1' });
  await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'edit it', tests: 'ok' } });
  return { e, t, tree: wt.path, other: repo, ctx: { core: e.h } };
}

test('a Codex worker whose folder is not the task\'s tree is refused: nothing is committed in either folder', async () => {
  const r = await released('hct-other');
  try {
    write(r.tree, 'a.txt', 'in the task tree\n'); write(r.other, 'b.txt', 'in the worker folder\n');
    const head = git(r.tree, 'rev-parse', 'HEAD'), headOther = git(r.other, 'rev-parse', 'HEAD');
    const task = await r.e.orch.task.get({ task_id: r.t.id });
    const got = await HC.commitFor({ id: 'cx1', substrate: 'codex', worktree: r.other }, task);
    assert.deepStrictEqual([got.made, got.reason], [false, 'tree']);
    assert.ok(got.error.includes(r.other) && got.error.includes(r.tree), got.error);
    assert.strictEqual(git(r.tree, 'rev-parse', 'HEAD'), head);
    assert.strictEqual(git(r.other, 'rev-parse', 'HEAD'), headOther);
    assert.match(git(r.tree, 'status', '--porcelain'), /a\.txt/, 'left uncommitted');
  } finally { await r.e.close(); }
});

test('a Codex worker with no folder on its row has its changes committed in the task\'s tree, and nowhere else', async () => {
  const r = await released('hct-nofolder');
  try {
    write(r.tree, 'a.txt', 'in the task tree\n'); write(r.other, 'b.txt', 'elsewhere\n');
    const task = await r.e.orch.task.get({ task_id: r.t.id });
    const got = await HC.commitFor({ id: 'cx1', substrate: 'codex', worktree: null }, task);
    assert.deepStrictEqual([got.made, got.files], [true, 1]);
    assert.strictEqual(git(r.tree, 'show', '--name-only', '--format=', 'HEAD').trim(), 'a.txt');
    assert.strictEqual(git(r.tree, 'rev-parse', 'HEAD'), got.head);
    assert.match(git(r.other, 'status', '--porcelain'), /b\.txt/, 'the other folder is untouched');
  } finally { await r.e.close(); }
});

test('a worker folder that is the task\'s tree (another spelling of the same path) commits there, as before', async () => {
  const r = await released('hct-same');
  try {
    write(r.tree, 'a.txt', 'x\n');
    const spelled = r.tree.split('/').join(path.sep);
    const task = await r.e.orch.task.get({ task_id: r.t.id });
    const got = await HC.commitFor({ id: 'cx1', substrate: 'codex', worktree: spelled }, task);
    assert.deepStrictEqual([got.made, got.files], [true, 1], JSON.stringify(got));
    assert.strictEqual(fs.existsSync(path.join(r.tree, 'a.txt')), true);
  } finally { await r.e.close(); }
});
