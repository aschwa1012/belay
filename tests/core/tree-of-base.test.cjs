'use strict';
require('../helpers/tmp.cjs');
// tree-of-base.test.cjs -- a task made in another task's tree (tree_of) is judged for its own change: it starts at the newest commit on the branch
// that finished work was judged on, so files that work already changed are not charged to it. Everything else on the branch or in the tree still is: a
// cancelled task's commits, uncommitted files, and work that nothing reviewed. Real core and real git.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { git, makeRepo, write, commit, guarded, rejectsCode } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest);

const { openCore } = core('index.cjs');
const OWNED = { files_within_owned: true };
let dir, repo, orch, n = 0;

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });

async function handBack(taskId, worktree, result = { branch: 'b' }) {
  const id = `w-${++n}`;
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree });
  const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
  try {
    const a = await orch.task.assign({ task_id: taskId, worker_id: id });
    await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  } finally { await c.close(); }
}
const head = (tree) => git(tree, 'rev-parse', 'HEAD');
const outsideOf = (t) => t.results.checks.find((c) => c.kind === 'files_within_owned').detail.outside;
async function review(on, verdict) {
  const r = await orch.task.create({ spec: `review ${on}`, depends_on: [on], acceptance: { verdict: true } });
  await handBack(r.id, dir, { verdict, summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
}
// A task done in a tree of its own, whose one commit adds first-<k>.txt.
async function first() {
  const file = `first-${++n}.txt`;
  const t = await orch.task.worktreeCreate({ task_id: (await orch.task.create({ spec: 'first', files_owned: [file], acceptance: OWNED })).id });
  const tree = t.worktree.path;
  write(tree, file, 'first\n'); commit(tree, 'add the first file');
  await handBack(t.id, tree);
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  return { id: t.id, tree, file, cut: t.worktree.base_sha, judged: head(tree) };
}
const second = (w, extra = {}) => orch.task.create({ spec: 'second', tree_of: w.id, files_owned: ['second.txt'], acceptance: OWNED, ...extra });
async function build(t, tree) {
  write(tree, 'second.txt', `${t.id}\n`); commit(tree, 'add the second file');
  await handBack(t.id, tree);
  return orch.task.evaluate({ task_id: t.id });
}

test('a task in the tree of merged work passes on its own change, made alone or in a batch', async () => {
  const w = await first();
  await orch.integration.merge({ task_ids: [w.id] });
  const t = await second(w);
  const done = await build(t, w.tree);
  assert.strictEqual(done.state, 'done', JSON.stringify(done.results.checks));
  assert.strictEqual(t.base, w.judged);
  const { tasks } = await orch.task.create({ tasks: [{ spec: 'third', tree_of: w.id, files_owned: ['third.txt'], acceptance: OWNED }] });
  assert.strictEqual(tasks[0].base, w.judged, 'nothing reviewed or merged the second task yet, so the start is still the merged work');
});

test('work whose review is cancelled after the new task is made stays charged to it, so it cannot be merged unseen', async () => {
  const w = await first();
  const r = await orch.task.create({ spec: 'review the first', depends_on: [w.id], acceptance: { verdict: true } });
  const t = await second(w);
  await orch.task.cancel({ task_id: r.id });
  assert.deepStrictEqual(outsideOf(await build(t, w.tree)), [w.file]);
  await rejectsCode(orch.integration.merge({ task_ids: [t.id] }), 'E_PRECONDITION');
});

test('unreviewed work, a cancelled task\'s commits and uncommitted files stay charged to the new task', async () => {
  const w = await first(); // done, with no review, no plan and no merge
  const early = await second(w);
  assert.deepStrictEqual(outsideOf(await build(early, w.tree)), [w.file]);
  await orch.task.cancel({ task_id: early.id });

  const r = await first();
  await review(r.id, 'holds');
  const dropped = await second(r, { files_owned: ['dropped.txt'] });
  write(r.tree, 'dropped.txt', 'x\n'); commit(r.tree, 'work that is then cancelled');
  await orch.task.cancel({ task_id: dropped.id });
  write(r.tree, 'loose.txt', 'never committed\n');
  const t = await second(r);
  assert.strictEqual(t.base, r.judged, 'the last commit that was judged, not the head');
  write(r.tree, 'second.txt', 'x\n'); git(r.tree, 'add', 'second.txt'); git(r.tree, 'commit', '-q', '-m', 'second');
  await handBack(t.id, r.tree);
  assert.deepStrictEqual(outsideOf(await orch.task.evaluate({ task_id: t.id })), ['dropped.txt', 'loose.txt']);
});

test('a base the orchestrator names is kept', async () => {
  const w = await first();
  await review(w.id, 'holds');
  const t = await second(w, { base: w.cut });
  assert.strictEqual(t.base, w.cut);
  assert.deepStrictEqual(outsideOf(await build(t, w.tree)), [w.file]);
});
