'use strict';
// owned-merge.test.cjs — files_within_owned judges what the task changed itself. After a conflict round the builder has merged the run's
// integration branch into its tree; the other tasks' files then differ from the recorded base but are not its changes, and undoing them is.
// The task is judged against the newest integration head belay recorded that its HEAD contains. Real git in temp dirs.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, git, guarded } = require('./worktree-helpers.cjs');

const { filesWithinOwned } = core('evaluate.cjs');
const { openCore } = core('index.cjs');
const OWNED = ['shared.txt', 'b/'];
const slow = guarded(test);

let dir;
before(() => { dir = sandbox(); });
after(() => cleanup(dir));

// main has shared.txt and other.txt; the integration branch holds task A's work (shared.txt changed, a-new.txt added, other.txt changed);
// task B is cut from main, edits shared.txt (a conflict with A) and adds b/x.txt. `head` is the integration head belay would have recorded.
function scene() {
  const repo = makeRepo(dir);
  write(repo, 'shared.txt', 'one\ntwo\nthree\n');
  write(repo, 'other.txt', 'o1\no2\n');
  commit(repo, 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'belay/integrate/r');
  write(repo, 'shared.txt', 'one\nTWO-A\nthree\n');
  write(repo, 'a-new.txt', 'a\n');
  write(repo, 'other.txt', 'o1\no2-A\n');
  commit(repo, 'task A');
  const head = git(repo, 'rev-parse', 'HEAD'), aCommit = head;
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'task-b', base);
  write(repo, 'shared.txt', 'one\nTWO-B\nthree\n');
  write(repo, 'b/x.txt', 'b\n');
  commit(repo, 'task B');
  return { repo, base, head, aCommit };
}
const merge = (repo, ...args) => cp.spawnSync('git', ['merge', ...args, 'belay/integrate/r'], { cwd: repo, encoding: 'utf8' });
// B merges the integration branch and resolves the shared.txt conflict (its own owned file).
function mergeIn(repo, { extra } = {}) {
  assert.notStrictEqual(merge(repo, '--no-commit', '--no-ff').status, 0, 'the merge conflicts');
  write(repo, 'shared.txt', 'one\nTWO-A+B\nthree\n');
  if (extra) extra();
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'merge the integration branch');
}
const judge = (s, heads = [s.head]) => filesWithinOwned(s.repo, OWNED, s.base, 'recorded', { heads });

test('the run\'s case: after the conflict round, work merged from other tasks is not the task\'s change', async () => {
  const s = scene();
  mergeIn(s.repo);
  const c = await judge(s);
  assert.deepStrictEqual([c.executable, c.passed, c.detail.outside], [true, true, []]);
  assert.deepStrictEqual(c.detail.changed, ['b/x.txt', 'shared.txt']);
  assert.deepStrictEqual(c.detail.merged_in, ['a-new.txt', 'other.txt'], 'named, so nothing is hidden');
  assert.strictEqual(c.detail.merged_head, s.head);
  const old = await judge(s, []); // what the check said before: every file the merge brought in
  assert.deepStrictEqual(old.detail.outside, ['a-new.txt', 'other.txt']);
  assert.strictEqual(old.passed, false);
});

test('a resolution that edits a file outside the task\'s paths differently from the merged head fails, naming it', async () => {
  const s = scene();
  mergeIn(s.repo, { extra: () => write(s.repo, 'other.txt', 'o1\nsomething neither side wrote\n') });
  const c = await judge(s);
  assert.strictEqual(c.passed, false);
  assert.deepStrictEqual(c.detail.outside, ['other.txt']);
  assert.match(c.detail.note, /differ from it/);
  assert.ok(c.detail.merged_in.includes('a-new.txt') && !c.detail.merged_in.includes('other.txt'));
});

test('undoing the merged work fails: a merge that takes "ours", and a git revert of the other task\'s commit', async () => {
  const a = scene();
  assert.strictEqual(merge(a.repo, '-s', 'ours', '--no-edit').status, 0, 'a merge that keeps this task\'s tree whole');
  const ours = await judge(a);
  assert.strictEqual(ours.passed, false);
  assert.deepStrictEqual(ours.detail.outside, ['a-new.txt', 'other.txt'], 'the other task\'s work is gone from the tree');
  const b = scene();
  mergeIn(b.repo);
  git(b.repo, 'revert', '--no-edit', '-X', 'ours', b.aCommit);
  const reverted = await judge(b);
  assert.strictEqual(reverted.passed, false, 'the files are back at their base content, which the diff from the base never shows');
  assert.ok(reverted.detail.outside.includes('a-new.txt') && reverted.detail.outside.includes('other.txt'));
  assert.strictEqual((await judge(b, [])).passed, true, 'judged from the base alone, the undo was invisible');
});

test('an ordinary commit outside the paths still fails, after the merge, and a resolution that takes the other side of a file it edited is the merged head\'s', async () => {
  const a = scene();
  mergeIn(a.repo);
  write(a.repo, 'z.txt', 'z\n');
  commit(a.repo, 'out of bounds, after the merge');
  assert.deepStrictEqual((await judge(a)).detail.outside, ['z.txt']);
  const b = scene();
  write(b.repo, 'other.txt', 'o1\nB-edit\n');
  commit(b.repo, 'out of bounds, before the merge');
  assert.notStrictEqual(merge(b.repo, '--no-commit', '--no-ff').status, 0);
  write(b.repo, 'shared.txt', 'one\nTWO-A+B\nthree\n');
  write(b.repo, 'other.txt', 'o1\no2-A\n'); // takes the integration side wholesale: nothing of the edit is left
  git(b.repo, 'add', '-A');
  git(b.repo, 'commit', '-q', '-m', 'merge');
  assert.strictEqual((await judge(b)).passed, true);
});

test('a merge from a branch that is not a recorded integration head excludes nothing', async () => {
  const s = scene();
  git(s.repo, 'checkout', '-q', '-b', 'unrelated', s.base);
  write(s.repo, 'u.txt', 'u\n');
  commit(s.repo, 'unrelated work');
  git(s.repo, 'checkout', '-q', 'task-b');
  git(s.repo, 'merge', '-q', '--no-edit', 'unrelated');
  const c = await judge(s); // the recorded head is not contained in this tree
  assert.strictEqual(c.passed, false);
  assert.deepStrictEqual(c.detail.outside, ['u.txt']);
  assert.strictEqual(c.detail.merged_head, undefined);
});

test('a task with no merge is judged exactly as before, with or without a recorded head', async () => {
  const s = scene();
  write(s.repo, 'elsewhere.txt', 'e\n');
  commit(s.repo, 'outside');
  const a = await judge(s), b = await judge(s, []);
  assert.deepStrictEqual([a.detail.outside, a.detail.changed], [b.detail.outside, b.detail.changed]);
  assert.deepStrictEqual(a.detail.outside, ['elsewhere.txt']);
  assert.strictEqual(a.detail.merged_in, undefined);
  write(s.repo, 'dirty.txt', 'd\n');
  assert.ok((await judge(s)).detail.outside.includes('dirty.txt'), 'uncommitted changes are the task\'s');
});

// Through the core, with a real integration row: task A is merged by belay, task B merges the run's branch.
async function world() {
  const d2 = sandbox();
  const orch = await openCore({ dataDir: `${d2}/data`, caller: callerFor('orchestrator'), embed: false });
  const op = await openCore({ dataDir: `${d2}/data`, caller: callerFor('operator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  const repo = makeRepo(d2);
  const run = callerFor('orchestrator').run_id, branch = `belay/integrate/${run}`;
  const TRIVIAL = { argv: [process.execPath, '-e', '0'] };
  const tree = async (spec, owned, file, extra = {}) => {
    const t = await orch.task.create({ spec, acceptance: { files_within_owned: true, commands: [TRIVIAL] }, files_owned: owned, ...extra });
    const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(w.path, file, `${file}\n`);
    commit(w.path, spec);
    return { id: t.id, path: w.path };
  };
  const a = await tree('task a', ['a/'], 'a/a.txt');
  assert.strictEqual((await orch.task.evaluate({ task_id: a.id })).state, 'done');
  const merged = await orch.integration.merge({ task_ids: [a.id] });
  assert.strictEqual(merged.state, 'evaluated');
  const close = async () => { await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(d2); };
  return { orch, op, repo, branch, tree, a, close, merged };
}
const filesCheck = (e) => e.results.checks.find((k) => k.kind === 'files_within_owned');

slow('through task.evaluate: a task that merged the run\'s branch is done on its own files, judged against the recorded head', async () => {
  const w = await world();
  try {
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    git(b.path, 'merge', '-q', '--no-edit', w.branch);
    const e = await w.orch.task.evaluate({ task_id: b.id });
    const c = filesCheck(e);
    assert.deepStrictEqual([e.state, c.passed, c.detail.outside, c.detail.merged_in], ['done', true, [], ['a/a.txt']]);
    assert.strictEqual(c.detail.merged_head, w.merged.head_sha);
    assert.strictEqual(e.results.integration_anomaly, undefined);
  } finally { await w.close(); }
});

slow('moving the run\'s integration branch over a task\'s own commits hides nothing: belay goes by its record, and says the branch moved', async () => {
  const w = await world();
  try {
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    git(b.path, 'merge', '-q', '--no-edit', w.branch);
    write(b.path, 'z.txt', 'out of bounds\n');
    commit(b.path, 'out of bounds\n\nCo-Authored-By: Someone <s@example.com>');
    git(b.path, 'update-ref', `refs/heads/${w.branch}`, 'HEAD'); // the worker moves the shared ref over its own commits
    const e = await w.orch.task.evaluate({ task_id: b.id });
    assert.notStrictEqual(e.state, 'done');
    assert.deepStrictEqual(filesCheck(e).detail.outside, ['z.txt'], 'the out-of-bounds commit is still the task\'s');
    const cm = e.results.checks.find((k) => k.kind === 'commit_messages');
    assert.ok(cm && cm.passed === false, 'and so is the attribution line');
    assert.strictEqual(e.results.integration_anomaly.branch, w.branch);
    assert.match(e.results.warning, /not where belay left it/);
  } finally { await w.close(); }
});

slow('while an integrate of the run is open, the live branch ahead of the record is explained: no warning, and a task that merged the live head is not charged for it', async () => {
  const PS = require('../../src/core/policy-stamp.cjs');
  const w = await world();
  let reached, release;
  const at = new Promise((r) => { reached = r; }), gate = new Promise((r) => { release = r; });
  try {
    const c = await w.tree('task c', ['c/'], 'c/c.txt');
    assert.strictEqual((await w.orch.task.evaluate({ task_id: c.id })).state, 'done');
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    PS.setHooksForTest({ at: async (p) => { if (p === 'merge.beforeRecord') { reached(); await gate; } } }); // the merge has happened, its final head is not yet written
    const merging = w.orch.integration.merge({ task_ids: [c.id] });
    await at;
    git(b.path, 'merge', '-q', '--no-edit', w.branch); // the live branch now holds tasks a and c; belay's record holds a
    const e = await w.orch.task.evaluate({ task_id: b.id });
    const k = filesCheck(e);
    assert.deepStrictEqual([e.state, k.passed, k.detail.outside], ['done', true, []]);
    assert.deepStrictEqual([...k.detail.merged_in].sort(), ['a/a.txt', 'c/c.txt']);
    assert.strictEqual(e.results.integration_anomaly, undefined, 'an open merge explains the live ref');
    assert.ok(!e.results.warning);
    release();
    assert.strictEqual((await merging).state, 'evaluated');
  } finally { release(); PS.setHooksForTest({}); await w.close(); }
});

slow('with no integrate open, a branch moved ahead of the record is an anomaly and hides nothing', async () => {
  const w = await world();
  try {
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    git(b.path, 'merge', '-q', '--no-edit', w.branch);
    write(b.path, 'z.txt', 'out of bounds\n');
    commit(b.path, 'out of bounds');
    git(b.path, 'update-ref', `refs/heads/${w.branch}`, 'HEAD');
    const e = await w.orch.task.evaluate({ task_id: b.id });
    assert.deepStrictEqual(filesCheck(e).detail.outside, ['z.txt']);
    assert.ok(e.results.integration_anomaly);
  } finally { await w.close(); }
});

slow('a task that merged a head belay recorded for another branch of the run is judged against it too', async () => {
  const w = await world();
  try {
    const x = await w.tree('task x', ['x/'], 'x/x.txt');
    assert.strictEqual((await w.orch.task.evaluate({ task_id: x.id })).state, 'done');
    await w.op.run.attach({ adapter_pid: process.pid, merge_into: 'allowed' }); // a branch the run did not make is the user's: the operator lets it merge
    const landed = await w.orch.integration.merge({ task_ids: [x.id], into: 'belay/integrate/side', base: w.merged.head_sha });
    assert.strictEqual(landed.state, 'evaluated', JSON.stringify(landed).slice(0, 700));
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    git(b.path, 'merge', '-q', '--no-edit', 'belay/integrate/side');
    const e = await w.orch.task.evaluate({ task_id: b.id });
    const k = filesCheck(e);
    assert.deepStrictEqual([e.state, k.passed, k.detail.outside], ['done', true, []], JSON.stringify((await w.orch.integration.list({})).integrations.map((r) => [r.into_branch, r.state, r.head_sha, r.head_after, r.target])));
    assert.ok(k.detail.merged_in.includes('x/x.txt'));
  } finally { await w.close(); }
});

slow('the open merge records its head at once: the branch equals a recorded head during the checks, and a worker moving the ref then raises the anomaly and hides nothing', async () => {
  const PS = require('../../src/core/policy-stamp.cjs');
  const w = await world();
  let reached, release;
  const at = new Promise((r) => { reached = r; }), gate = new Promise((r) => { release = r; });
  try {
    const c = await w.tree('task c', ['c/'], 'c/c.txt');
    assert.strictEqual((await w.orch.task.evaluate({ task_id: c.id })).state, 'done');
    const b = await w.tree('task b', ['b/'], 'b/b.txt');
    PS.setHooksForTest({ at: async (p) => { if (p === 'merge.beforeRecord') { reached(); await gate; } } });
    const merging = w.orch.integration.merge({ task_ids: [c.id] });
    await at;
    const open = (await w.orch.integration.list({})).integrations.find((r) => r.state === 'merging');
    assert.ok(open && open.head_sha !== open.base_sha, 'the open row already holds the head the merge reached');
    assert.strictEqual(open.head_sha, git(w.repo, 'rev-parse', w.branch), 'and it is the live branch');
    assert.deepStrictEqual(open.merged, [], 'but it lists nothing as merged');
    git(b.path, 'merge', '-q', '--no-edit', w.branch);
    write(b.path, 'z.txt', 'out of bounds\n');
    commit(b.path, 'out of bounds');
    git(b.path, 'update-ref', `refs/heads/${w.branch}`, 'HEAD'); // the worker moves the shared ref during the open merge
    const e = await w.orch.task.evaluate({ task_id: b.id });
    assert.notStrictEqual(e.state, 'done');
    assert.deepStrictEqual(filesCheck(e).detail.outside, ['z.txt']);
    assert.match(e.results.integration_anomaly.message, /not where belay left it/);
    release();
    await merging.catch(() => {});
  } finally { release(); PS.setHooksForTest({}); await w.close(); }
});

test('a recorded head that no longer exists is left out: the one call still answers, and the head that exists is used', async () => {
  const s = scene();
  mergeIn(s.repo);
  const gone = '0000000000000000000000000000000000000001';
  const c = await judge(s, [gone, s.head]);
  assert.deepStrictEqual([c.passed, c.detail.merged_head], [true, s.head]);
  const only = await judge(s, [gone]);
  assert.strictEqual(only.detail.merged_head, undefined, 'only a missing head: judged from the base, as with none');
});
