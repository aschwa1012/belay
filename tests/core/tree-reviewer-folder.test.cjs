'use strict';
require('../helpers/tmp.cjs');
// tree-reviewer-folder.test.cjs — a reviewer whose folder is a tree does not occupy it, whatever review lease it holds elsewhere.
// Rows are shaped as the run manager writes them: a Claude Code reviewer whose folder is A's tree, a builder in a neutral home.
// The real assign and the plan's check_only pre-check take the same path (assertTree) and are asserted to agree in every case.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');
const { teardown } = require('../helpers/teardown.cjs');

const { openCore } = core('index.cjs');
let dir, repo, orch, op, home, doneTask, n = 0;

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  home = `${dir}/home`;
  fs.mkdirSync(home, { recursive: true });
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  doneTask = await orch.task.create({ spec: 'done work', files_owned: ['done.js'], acceptance: { files_within_owned: true } });
  const dp = (await orch.task.worktreeCreate({ task_id: doneTask.id })).worktree.path;
  assert.strictEqual((await orch.task.evaluate({ task_id: doneTask.id, worktree: dp })).state, 'done');
});

after(async () => {
  await teardown(null, [() => op && op.close(), () => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]);
});

const w = (id, worktree) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, worktree });
async function tree() {
  const i = ++n;
  const a = await orch.task.create({ spec: `work${i}`, files_owned: [`r${i}/a.js`], acceptance: { files_within_owned: true } });
  const T = (await orch.task.worktreeCreate({ task_id: a.id })).worktree.path;
  const followUp = await orch.task.create({ spec: `follow-up${i}`, files_owned: [`r${i}/b.js`], acceptance: { files_within_owned: true }, tree_of: a.id });
  const review = (tag) => orch.task.create({ spec: `review${i}${tag}`, depends_on: [doneTask.id], acceptance: { verdict: true } });
  return { i, T, followUp, review, builder: `bld${i}`, reviewer: `rev${i}` };
}
// check_only and the real assign agree: both assigned, or both refused with the same code.
async function both(taskId, workerId, want) {
  const args = { task_id: taskId, worker_id: workerId };
  const chk = await orch.task.assign({ ...args, check_only: true, substrate: 'claude-code', worktree: home }).then(() => 'assigned', (e) => e.code);
  const real = await orch.task.assign(args).then((r) => r, (e) => e);
  assert.strictEqual(chk, want === 'assigned' ? 'assigned' : want, 'check_only');
  if (want === 'assigned') { assert.ok(real.new_lease, 'assigned'); return real; }
  assert.strictEqual(real.code, want);
  return real;
}

test('(a) the reviewer is mid-review on task B when the follow-up is assigned in A\'s tree: assigned, check_only agrees', async () => {
  const t = await tree();
  await w(t.reviewer, t.T);
  await w(t.builder, home);
  const b = await t.review('B');
  const rl = (await orch.task.assign({ task_id: b.id, worker_id: t.reviewer })).new_lease;
  const r = await both(t.followUp.id, t.builder, 'assigned');
  assert.strictEqual(r.new_lease.holder, t.builder);
  const open = await op.lease.release({ lease_id: rl.id, reason: 'test' });
  assert.ok(open);
});

test('(b) the follow-up is assigned first and the reviewer then takes B: the grant stands, no refusal either way', async () => {
  const t = await tree();
  await w(t.reviewer, t.T);
  await w(t.builder, home);
  const b0 = await t.review('B0'); // the reviewer's earlier review, released: the reviewer the plan keeps for the re-review
  await op.lease.release({ lease_id: (await orch.task.assign({ task_id: b0.id, worker_id: t.reviewer })).new_lease.id, reason: 'test' });
  const r = await both(t.followUp.id, t.builder, 'assigned');
  const b = await t.review('B');
  const rl = await orch.task.assign({ task_id: b.id, worker_id: t.reviewer });
  assert.ok(rl.new_lease);
  assert.strictEqual((await orch.task.get({ task_id: t.followUp.id })).lease.holder, t.builder);
  await op.lease.release({ lease_id: r.new_lease.id, reason: 'test' });
  // a second follow-up after the builder released, with the reviewer still mid-review
  const f2 = await orch.task.create({ spec: `again${t.i}`, files_owned: [`r${t.i}/c.js`], acceptance: { files_within_owned: true }, tree_of: t.followUp.id });
  await both(f2.id, t.builder, 'assigned');
});

test('a builder (no lease at all) or a folder worker whose newest lease is work still occupies; check_only agrees', async () => {
  const t = await tree();
  await w(t.builder, home);
  await w(t.reviewer, t.T); // no lease at all: a builder sitting there
  await both(t.followUp.id, t.builder, 'E_PRECONDITION');
  const x = await tree();
  await w(x.builder, home);
  await w(x.reviewer, x.T);
  const old = await orch.task.create({ spec: `old${x.i}`, files_owned: [`r${x.i}/o.js`], acceptance: { files_within_owned: true }, tree_of: (await orch.task.get({ task_id: x.followUp.id })).tree_of || undefined });
  const l = (await orch.task.assign({ task_id: old.id, worker_id: x.reviewer })).new_lease;
  await op.lease.release({ lease_id: l.id, reason: 'test' }); // released work lease: newest is work
  await both(x.followUp.id, x.builder, 'E_PRECONDITION');
});
