'use strict';
require('../helpers/tmp.cjs');
// policy-named-build-tree.test.cjs — a plan's build step that names a worker cuts the task its own tree before handing it over, as the spawn path does,
// so a small pool of builders can be given many tasks, each built in its own tree and merged. The real core, real git, the real policy executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const CHECKS = [{ argv: [process.execPath, '-e', 'process.exit(0)'] }];
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
const home = (e, id) => `${e.dir}/data/workers/${id}/home`; // the folder a Claude Code worker that goes to its task's tree is launched in
const stepsOf = (e) => M.stepsOf(e).filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]);

async function setup(label) {
  const e = await M.env({ label });
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await e.orch.run.setMergeChecks({ merge_checks: CHECKS });
  return { e, repo };
}

// The named builder hands back the task it holds, in the task's tree, and the review and merge follow.
async function finish(e, id) {
  const row = await M.rowOf(e, id);
  const wt = row.worktree.path;
  write(wt, `${id}.txt`, `${id}\n`); commit(wt, `task ${id}`);
  const lease = M.leaseOf(e, id);
  await (await e.worker(lease.holder)).lease.release({ lease_id: lease.id, reason: 'done', result: { branch: row.worktree.branch, head: git(wt, 'rev-parse', 'HEAD') } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: id, trigger: 'release' })).state, 'done');
  await e.tick(); // the review goes to rv
  const rl = e.raw("SELECT l.id, l.task_id FROM lease l JOIN task t ON t.id = l.task_id WHERE l.holder = 'rv' ORDER BY l.seq DESC LIMIT 1")[0];
  await (await e.worker('rv')).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await e.h.task.evaluate({ task_id: rl.task_id, worktree: wt, trigger: 'release' });
  return e.tick(); // the merge
}

test('a named build cuts the task its own tree, and two tasks for one builder are built one after another, each merged', async () => {
  const { e } = await setup('named-tree-pool');
  try {
    for (const id of ['nt-a', 'nt-b']) await e.orch.task.create({ id, spec: `write ${id}.txt`, acceptance: M.PASS, policy: PLAN });
    await e.worker('b1', home(e, 'b1'));
    await e.worker('rv', home(e, 'rv'));
    const first = await e.tick();
    assert.deepStrictEqual(first.steps.filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]), [['nt-a', 'done'], ['nt-b', 'skipped']], 'the second waits behind the builder');
    const a = await M.rowOf(e, 'nt-a');
    assert.ok(a.worktree && a.worktree.path && a.worktree.branch === 'belay/nt-a', 'the task was cut its own tree');
    assert.strictEqual(a.lease.holder, 'b1');
    assert.ok(!(await M.rowOf(e, 'nt-b')).lease, 'the second is not assigned');
    const out = await finish(e, 'nt-a');
    assert.ok(out.steps.some((s) => s.step === 'integrate' && s.task_id === 'nt-a' && s.outcome === 'done'), 'the merge is not refused');
    assert.strictEqual((await M.rowOf(e, 'nt-a')).integration.state, 'merged');
    await e.tick();
    const b = await M.rowOf(e, 'nt-b');
    assert.strictEqual(b.lease && b.lease.holder, 'b1', 'once the builder is free the second task is given to it');
    assert.strictEqual(b.worktree.branch, 'belay/nt-b');
    assert.notStrictEqual(b.worktree.path, a.worktree.path, 'in a tree of its own');
    await finish(e, 'nt-b');
    assert.strictEqual((await M.rowOf(e, 'nt-b')).integration.state, 'merged');
  } finally { await e.close(); }
});

test('a task that already has a tree (its own, or through tree_of) is not cut another', async () => {
  const { e, repo } = await setup('named-tree-kept');
  try {
    await e.orch.task.create({ id: 'k-a', spec: 'a', acceptance: M.PASS, policy: { ...PLAN, build: { worker: 'b1' } } });
    const wt = (await e.op.task.worktreeCreate({ task_id: 'k-a', repo })).worktree;
    await e.worker('b1', home(e, 'b1'));
    await e.tick();
    const a = await M.rowOf(e, 'k-a');
    assert.strictEqual(a.worktree.path, wt.path, 'the tree it had');
    assert.strictEqual(a.lease.holder, 'b1');
    assert.strictEqual(git(repo, 'branch', '--list', 'belay/k-a').trim().replace(/^[*+] /, ''), 'belay/k-a');
  } finally { await e.close(); }
});

// A plan that does not merge needs no tree of its own: a named builder is handed the task as it always was, with no tree cut and no refusal. Every
// run here records a project directory (setup attaches one), so the tree-cutting code is reached.
test('under a plan that does not merge, a named builder launched inside a tree is handed a tree-less task, with no tree cut', async () => {
  const { e, repo } = await setup('named-tree-nomerge-claude');
  try {
    await e.orch.task.create({ id: 'n-other', spec: 'other', acceptance: M.PASS });
    const other = (await e.op.task.worktreeCreate({ task_id: 'n-other', repo })).worktree;
    await e.worker('t1', other.path);
    await e.orch.task.create({ id: 'n-a', spec: 'a', acceptance: M.PASS, policy: { build: { worker: 't1' } } });
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]), [['n-a', 'done']]);
    const a = await M.rowOf(e, 'n-a');
    assert.ok(!a.worktree, 'no tree cut for the task');
    assert.ok(!git(repo, 'branch', '--list', 'belay/n-a').trim(), 'and no branch made');
    assert.strictEqual(a.lease && a.lease.holder, 't1', 'the task was handed over');
  } finally { await e.close(); }
});

test('under a plan that does not merge, a named Codex builder is handed a tree-less task, with no tree cut', async () => {
  const { e, repo } = await setup('named-tree-nomerge-codex');
  try {
    await e.orch.worker.write({ id: 'cx1', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx1', last_event_at: Date.now(), worktree: e.dir });
    await e.orch.task.create({ id: 'n-c', spec: 'c', acceptance: M.PASS, policy: { build: { worker: 'cx1' } } });
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]), [['n-c', 'done']]);
    const c = await M.rowOf(e, 'n-c');
    assert.ok(!c.worktree, 'no tree cut for the task');
    assert.ok(!git(repo, 'branch', '--list', 'belay/n-c').trim(), 'and no branch made');
    assert.strictEqual(c.lease && c.lease.holder, 'cx1', 'the task was handed over');
  } finally { await e.close(); }
});

test('under a plan that merges, a named Codex builder is refused, with no tree cut', async () => {
  const { e, repo } = await setup('named-tree-merge-codex');
  try {
    await e.orch.worker.write({ id: 'cx1', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx1', last_event_at: Date.now(), worktree: e.dir });
    await e.orch.task.create({ id: 'm-c', spec: 'c', acceptance: M.PASS, policy: { ...PLAN, build: { worker: 'cx1' } } });
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]), [['m-c', 'exception']]);
    assert.match(M.stepsOf(e).find((s) => s.task_id === 'm-c').error, /not a Claude Code worker.*no tree was cut/);
    assert.ok(!(await M.rowOf(e, 'm-c')).worktree, 'no tree on the task');
    assert.ok(!git(repo, 'branch', '--list', 'belay/m-c').trim(), 'and no branch left behind');
  } finally { await e.close(); }
});

test('a worker launched inside a tree is refused, with no tree cut', async () => {
  const { e, repo } = await setup('named-tree-launched');
  try {
    await e.orch.task.create({ id: 'l-other', spec: 'other', acceptance: M.PASS });
    const other = (await e.op.task.worktreeCreate({ task_id: 'l-other', repo })).worktree;
    await e.worker('t1', other.path);
    await e.orch.task.create({ id: 'l-a', spec: 'a', acceptance: M.PASS, policy: { ...PLAN, build: { worker: 't1' } } });
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome]), [['l-a', 'exception']]);
    assert.match(M.stepsOf(e).find((s) => s.task_id === 'l-a').error, /launched inside a tree.*no tree was cut.*tree_of/);
    assert.ok(!(await M.rowOf(e, 'l-a')).worktree, 'no tree on the task');
    assert.ok(!git(repo, 'branch', '--list', 'belay/l-a').trim(), 'and no branch left behind');
    assert.ok(!(await M.rowOf(e, 'l-a')).lease, 'nor a lease');
  } finally { await e.close(); }
});
