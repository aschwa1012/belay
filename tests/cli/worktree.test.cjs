'use strict';
// worktree.test.cjs — ADR 0053 decision 7: `belay worktree create|remove|merge` and `belay worktrees`, run as the built CLI in
// its own process against a sandbox store whose owner is this test's orchestrator core. The CLI is spawned asynchronously:
// this process serves the store, so a synchronous spawn would wait on itself.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { makeRepo, linkModules, git, write, commit, stageRuns, guarded } = require('../core/worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded

const { openCore } = core('index.cjs');
const BIN = path.resolve(__dirname, '..', '..', 'src', 'cli', 'belay.cjs');

let dir, data, repo, orch;

function belay(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve({ code, out, err, json: (() => { try { return JSON.parse(code === 0 ? out : err); } catch { return null; } })() })); // a failure's receipt goes to stderr
  });
}

before(async () => {
  dir = sandbox();
  data = `${dir}/data`;
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: data, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  await stageRuns(data, ["cli", "cli-fail", "cli-solo", "cli-stop", "cli-stop2"]);
});

after(async () => {
  await orch.shutdownOwner();
  await orch.close();
  cleanup(dir);
});

test('worktrees on an empty data dir answers and creates nothing', async () => {
  const empty = `${dir}/empty-data`;
  const r = await belay(['worktrees', '--data', empty], dir);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /no worktrees/);
  assert.ok(!fs.existsSync(empty), 'a read made no data dir');
});

test('usage errors exit 2 and name the subcommands', async () => {
  for (const args of [['worktree'], ['worktree', 'frob'], ['worktree', 'create'], ['worktree', 'remove', 'a', 'b'], ['worktree', 'merge', '--into']]) {
    const r = await belay([...args, '--data', data], repo);
    assert.strictEqual(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /usage: belay worktree create/);
  }
});

test('a verb refuses an option that another verb takes, as a usage error', async () => {
  const cases = [
    [['create', 't1', '--force'], /--force is not an option of worktree create/],
    [['create', 't1', '--into', 'x'], /--into is not an option of worktree create/],
    [['remove', 't1', '--take-over'], /--take-over is not an option of worktree remove <task-id>/],
    [['remove', '--integration', 'i1', '--delete-branch'], /--delete-branch is not an option of worktree remove --integration/],
    [['merge', 't1', '--force'], /--force is not an option of worktree merge/],
    [['merge', 't1', '--delete-branch'], /--delete-branch is not an option of worktree merge/],
  ];
  for (const [args, re] of cases) {
    const r = await belay(['worktree', ...args, '--data', data], repo);
    assert.strictEqual(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, re);
  }
});

test('create, list, merge and remove a task\'s worktree from the CLI', async () => {
  const check = { argv: [process.execPath, '-e', "require('fs').accessSync('cli.txt')"] };
  const t = await orch.task.create({ spec: 'cli', acceptance: { commands: [check] } });
  const made = await belay(['worktree', 'create', t.id, '--data', data, '--json'], repo);
  assert.strictEqual(made.code, 0, made.err);
  const w = made.json.worktree;
  assert.strictEqual(w.repo, repo, 'the repository is the one the CLI ran in');
  assert.strictEqual(w.created_by, 'operator');

  const listed = await belay(['worktrees', '--all', '--data', data, '--json'], repo);
  assert.strictEqual(listed.code, 0, listed.err);
  assert.deepStrictEqual(listed.json.worktrees.map((x) => [x.task_id, x.path]), [[t.id, w.path]]);

  write(w.path, 'cli.txt', 'cli\n');
  commit(w.path, 'cli');
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  const merged = await belay(['worktree', 'merge', t.id, '--into', 'belay/integrate/cli', '--data', data], repo);
  assert.strictEqual(merged.code, 0, merged.err);
  assert.match(merged.out, /: evaluated/);
  assert.match(merged.out, /passed: true/);
  // `belay tasks` shows whether the task's branch landed beside its work state, in one cell.
  const tasks = await belay(['tasks', '--all', '--data', data], repo);
  assert.strictEqual(tasks.code, 0, tasks.err);
  assert.match(tasks.out, /integration/);
  assert.match(tasks.out, /merged:belay\/integrate\/cli:passed/);

  const removed = await belay(['worktree', 'remove', t.id, '--data', data], repo);
  assert.strictEqual(removed.code, 0, removed.err);
  assert.ok(removed.out.includes(`worktree ${w.path} removed;`), removed.out);
  assert.ok(!fs.existsSync(w.path));
  const again = await belay(['worktree', 'remove', t.id, '--data', data, '--json'], repo);
  assert.strictEqual(again.code, 1);
  assert.strictEqual(again.json.error.code, 'E_NOT_FOUND');

  const { integrations } = await orch.integration.list({});
  const int = integrations.find((r) => r.into_branch === 'belay/integrate/cli');
  const gone = await belay(['worktree', 'remove', '--integration', int.id, '--data', data], repo);
  assert.strictEqual(gone.code, 0, gone.err);
  assert.ok(!fs.existsSync(int.worktree));
});

// A done task, its worktree made by the CLI in the repository it runs in, its files committed there.
async function doneTask(files, commands) {
  const t = await orch.task.create({ spec: Object.keys(files).join(','), acceptance: { commands } });
  const w = (await belay(['worktree', 'create', t.id, '--data', data, '--json'], repo)).json.worktree;
  for (const [rel, text] of Object.entries(files)) write(w.path, rel, text);
  commit(w.path, t.id);
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  return t;
}

const keep = { argv: [process.execPath, '-e', "require('fs').accessSync('base/keep.txt')"] };

test('the operator sees unchecked and not merged work: in merge output and in belay tasks', async () => {
  const a = await doneTask({ 'base/keep.txt': 'from a\n' }, [keep]);
  const b = await doneTask({ 'base/keep.txt': 'from b\n' }, [keep]);
  const stopped = await belay(['worktree', 'merge', a.id, b.id, '--into', 'belay/integrate/cli-stop', '--no-evaluate', '--data', data], repo);
  assert.strictEqual(stopped.code, 1); // a stopped merge exits 1, and its receipt goes to stderr
  assert.ok(stopped.err.includes(`not merged ${b.id} (conflict)`), stopped.err);
  assert.match(stopped.err, /merged work unchecked/);
  assert.match(stopped.err, new RegExp(`review at merge: ${a.id} not reviewed`), 'a hand merge says what it skipped');
  assert.match(stopped.err, /merge checks were not run/);
  const checked = await belay(['worktree', 'merge', a.id, b.id, '--into', 'belay/integrate/cli-stop2', '--data', data], repo);
  assert.strictEqual(checked.code, 1);
  assert.match(checked.err, /pass .*\n {2}passed: false/, 'a stopped integration prints the checks of what landed');
  assert.doesNotMatch(checked.err, /merged work unchecked/);

  const listed = await belay(['tasks', '--all', '--data', data, '--json'], repo);
  assert.strictEqual(listed.code, 0, listed.err);
  const text = (await belay(['tasks', '--all', '--data', data], repo)).out;
  const line = (id) => text.split('\n').find((l) => l.startsWith(id)) || '';
  assert.match(line(a.id), /merged:belay\/integrate\/cli-stop2:passed/, 'the newest merge of a leads');
  assert.match(line(b.id), /conflict:belay\/integrate\/cli-stop2/);
  const ia = listed.json.tasks.find((t) => t.id === a.id).integration;
  assert.deepStrictEqual(ia.elsewhere, [{ into: 'belay/integrate/cli-stop', state: 'merged' }]);
});

test('without --into a merge goes to the branch of the tasks\' run and is that run\'s; tasks of two runs are refused with the choices', async () => {
  const a = await doneTask({ 'mine.txt': 'm\n' }, [keep]);
  const r = await belay(['worktree', 'merge', a.id, '--data', data, '--json'], repo);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual([r.json.into_branch, r.json.run_id, r.json.written_by], [`belay/integrate/${a.run_id}`, a.run_id, 'operator']);
  const other = await openCore({ dataDir: data, caller: { ...callerFor('orchestrator'), run_id: 'cli-stop' }, embed: false });
  let b;
  try { b = await other.task.create({ spec: 'other run' }); } finally { await other.close(); }
  const both = await belay(['worktree', 'merge', a.id, b.id, '--data', data], repo);
  assert.strictEqual(both.code, 2, both.err);
  assert.ok(both.err.includes(`--into belay/integrate/${a.run_id}`) && both.err.includes('--into belay/integrate/cli-stop'), both.err);
});

test('a merge into the checked-out branch exits 1, says the branch did not move, and its landing command works', async () => {
  const t = await doneTask({ 'landed.txt': 'l\n' }, [keep]);
  const head = git(repo, 'rev-parse', 'main');
  const r = await belay(['worktree', 'merge', t.id, '--into', 'main', '--data', data], repo);
  assert.strictEqual(r.code, 1, r.out);
  assert.strictEqual(git(repo, 'rev-parse', 'main'), head);
  assert.match(r.err, /main did not move/);
  assert.ok(r.err.includes(`review at merge: ${t.id} not reviewed`), r.err);
  const land = (x) => git(repo, 'merge', '-q', '--ff-only', /git merge --ff-only ([0-9a-f]+)\n/.exec(x.err)[1]);
  write(repo, 'own.txt', 'o\n');
  commit(repo, 'a commit of the user'); // main has moved: the line is refused, and the command gives a new one, as its text says
  assert.throws(() => land(r));
  assert.match(r.err, /run this belay command again/);
  land(await belay(['worktree', 'merge', t.id, '--into', 'main', '--data', data], repo));
  assert.ok(fs.existsSync(`${repo}/landed.txt`));
});

test('--no-evaluate into a branch of the user that is not checked out lands, says it was not checked, and exits 0', async () => {
  const t = await doneTask({ 'quick.txt': 'q\n' }, [keep]);
  git(repo, 'branch', 'feature/quick');
  const r = await belay(['worktree', 'merge', t.id, '--into', 'feature/quick', '--no-evaluate', '--data', data], repo);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /merged, not checked/);
  assert.strictEqual(git(repo, 'show', 'feature/quick:quick.txt'), 'q');
});

test('a removal that leaves files on disk names them and exits 1', async (c) => {
  const copy = core('tree-modules-copy.cjs'), file = copy.file;
  c.after(() => { copy.file = file; });
  linkModules(); // a tree whose node_modules could not be copied: it has a link to the user's
  const t = await doneTask({ 'left.txt': 'l\n' }, [keep]);
  const w = (await orch.task.get({ task_id: t.id })).worktree;
  fs.rmSync(git(w.path, 'rev-parse', '--absolute-git-dir'), { recursive: true, force: true }); // git no longer lists the tree
  const r = await belay(['worktree', 'remove', t.id, '--data', data], repo);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(fs.existsSync(`${w.path}/left.txt`));
  assert.ok(r.err.includes('NOT fully removed') && r.err.includes(w.path), r.err);
  assert.ok(r.err.includes(`take out the link(s) ${w.path}/node_modules`), 'a link a hand delete could go through is named');
});

test('removing a tree already removed through a task that shared it says so', async () => {
  const t = await doneTask({ 'shared.txt': 's\n' }, [keep]);
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo }); // tree_of needs a run with a project directory
  const other = await orch.task.create({ spec: 'same tree', tree_of: t.id, acceptance: { commands: [keep] } });
  assert.strictEqual((await orch.task.evaluate({ task_id: other.id })).state, 'done');
  const w = other.worktree.path;
  fs.rmSync(git(w, 'rev-parse', '--absolute-git-dir'), { recursive: true, force: true }); // so the first removal leaves the files
  assert.strictEqual((await belay(['worktree', 'remove', t.id, '--data', data], repo)).code, 1);
  const left = await belay(['worktree', 'remove', other.id, '--data', data], repo);
  assert.strictEqual(left.code, 1, left.out);
  assert.ok(left.err.includes(`left on disk at ${w}`), left.err);
  fs.rmSync(w, { recursive: true, force: true });
  const r = await belay(['worktree', 'remove', other.id, '--data', data], repo);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`already removed, through task ${t.id}`));
});

test('the operator sees failed and unchecked merges in belay tasks', async () => {
  const notBoth = { argv: [process.execPath, '-e', "const f=require('fs');process.exit(f.existsSync('x.txt')&&f.existsSync('y.txt')?1:0)"] };
  const x = await doneTask({ 'x.txt': 'x\n' }, [notBoth]);
  const y = await doneTask({ 'y.txt': 'y\n' }, [notBoth]);
  const failed = await belay(['worktree', 'merge', x.id, y.id, '--into', 'belay/integrate/cli-fail', '--data', data], repo);
  assert.strictEqual(failed.code, 1);
  const text = (await belay(['tasks', '--all', '--data', data], repo)).out;
  assert.match(text.split('\n').find((l) => l.startsWith(x.id)) || '', /merged:belay\/integrate\/cli-fail:failed/);
  // A merge made with --no-evaluate was never checked: belay tasks says so when that is the newest merge.
  const solo = await doneTask({ 'solo.txt': 's\n' }, [keep]);
  await belay(['worktree', 'merge', solo.id, '--into', 'belay/integrate/cli-solo', '--no-evaluate', '--data', data], repo);
  const after = (await belay(['tasks', '--all', '--data', data], repo)).out;
  assert.match(after.split('\n').find((l) => l.startsWith(solo.id)), /merged:belay\/integrate\/cli-solo:unchecked/);
});

test('the prune text names integration trees, and a failed integration tree does not throw', () => {
  const { pruneText } = require('../../src/cli/cmd-worktree.cjs');
  const base = { runs: [], pins: [], pins_dropped: [], removed: [], would_remove: [], kept: [], failed: [] };
  const t = pruneText({ ...base, dry_run: false, integration_removed: [{ id: 'i1', path: 'C:/t/i1', branch: 'b', run_id: 'r', head: 'a'.repeat(40) }],
    integration_kept: [{ id: 'i2', path: 'C:/t/i2', branch: 'b', run_id: 'r', reason: 'dirty' }], failed: [{ id: 'i3', path: 'C:/t/i3', branch: 'b', run_id: 'r', code: 'E_GIT', error: 'locked' }] });
  assert.match(t, /removed 1 tree\(s\), kept 1, failed 1/);
  assert.match(t, /removed C:\/t\/i1 \(integration i1, run r/);
  assert.match(t, /kept C:\/t\/i2 .*: dirty/);
  assert.match(t, /not removed C:\/t\/i3 \(integration i3.*E_GIT: locked/);
  const d = pruneText({ ...base, dry_run: true, integration_would_remove: [{ id: 'i4', path: 'C:/t/i4', branch: 'b', run_id: 'r' }] });
  assert.match(d, /would remove 1 tree\(s\)/);
});

test('the prune text names the remove command for a kept unmerged tree', () => {
  const { pruneText } = require('../../src/cli/cmd-worktree.cjs');
  const base = { runs: [], pins: [], pins_dropped: [], removed: [], would_remove: [], failed: [], dry_run: true };
  const t = pruneText({ ...base, kept: [{ task_ids: ['t9'], path: 'C:/t/t9', branch: 'b', run_id: 'r', reason: 'not_merged' }] });
  assert.match(t, /belay worktree remove t9/);
});

test('the merge text names each review state, and prints nothing false for an earlier plan merge', () => {
  const { mergeText } = require('../../src/cli/cmd-worktree.cjs');
  const e = (task_id, review_at_merge) => ({ task_id, branch: `b-${task_id}`, by_this_call: true, review_at_merge });
  const row = (merged, extra = {}) => ({ id: 'i1', into_branch: 'x', worktree: 'C:/t', state: 'merged', merged, ...extra });
  const t = mergeText(row([e('a', { state: 'holds', review_id: 'r1' }), e('b', { state: 'pending', review_id: 'r1', unreviewed_fix: 'f9' }),
    e('c', { state: 'refuted', review_id: 'r2' }), e('d', { state: 'pending', review_id: 'r3' }), e('f', { state: null, review_id: null })]), new Map([['r2', 'w7']]));
  assert.match(t, /review at merge: a held; b held, but not for fix f9; c refuted by w7; d review not decided; f not reviewed\n/);
  assert.match(t, /merge checks were not run/);
  assert.doesNotMatch(mergeText(row([e('a', null)], { existing: true })), /review at merge|were not run/, 'an earlier plan merge handed back');
  assert.doesNotMatch(mergeText(row([e('a', null)], { checks: [{ argv: ['x'], task_ids: ['a'], passed: true, run_level: true }], passed: true })), /were not run/);
  assert.match(mergeText(row([], { state: 'evaluated', target: 'user', applied: 'none', passed: false, checks: [], error: { message: 'a check failed; x was not moved' } })), /x was not moved/);
});
