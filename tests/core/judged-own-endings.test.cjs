'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// judged-own-endings.test.cjs — a repository's own core.autocrlf=false wins over the system's true when belay records what it judged,
// as it does for the coder's plain git commit, and a submodule, which does not read that false, still reads the system's true. The
// system config is this test's own file: belay's hardened calls drop every GIT_* variable, so GIT_CONFIG_SYSTEM is put back for each
// call that leaves the system config on, and the code under test runs in this process.

const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit, guarded } = require('./worktree-helpers.cjs');
const test = guarded(require('node:test').test);

const EV = core('evaluate.cjs');
const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

// A sandbox whose git-safe calls see a system config of core.autocrlf=true, whatever the machine's own says.
function withSystem(t) {
  const dir = sandbox();
  const home = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM };
  process.env.HOME = process.env.XDG_CONFIG_HOME = dir; // the developer's own ~/.gitconfig may set autocrlf, which wins over the system's
  const system = `${dir}/system-gitconfig`;
  fs.writeFileSync(system, '[core]\n\tautocrlf = true\n');
  process.env.GIT_CONFIG_SYSTEM = system; // for the test's own git and belay's writing calls (a task's tree)
  const real = EV.runCommand;
  const seen = { reads: 0 };
  EV.runCommand = (argv, cwd, ms, o = {}) => {
    if (!o.env || !o.env.GIT_ATTR_NOSYSTEM || o.env.GIT_CONFIG_NOSYSTEM) return real(argv, cwd, ms, o);
    seen.reads++;
    return real(argv, cwd, ms, { ...o, env: { ...o.env, GIT_CONFIG_SYSTEM: system } });
  };
  t.after(() => {
    EV.runCommand = real;
    for (const [k, v] of Object.entries(home)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    cleanup(dir);
  });
  return { dir, system, seen };
}

test('a new CRLF file judged uncommitted and then committed merges, with a system autocrlf=true and the repository\'s own false', async (t) => {
  const { dir, seen } = withSystem(t);
  const store = new Store(`${dir}/memory.db`);
  try {
    const repo = makeRepo(dir); // it sets core.autocrlf=false in the repository's config
    const E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
    const call = (method, args, caller = callerFor('orchestrator')) => E.handle(method, { caller, ...args });

    await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, callerFor('operator'));
    const made = await call('task.create', { spec: 'add a file', acceptance: PASS });
    const tree = (await call('task.worktreeCreate', { task_id: made.id })).worktree.path;
    write(tree, 'new.txt', 'one\r\ntwo\r\n');
    await call('worker.write', { id: 'w-1', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-1', last_event_at: Date.now(), worktree: tree });
    const a = await call('task.assign', { task_id: made.id, worker_id: 'w-1' });
    await call('lease.release', { lease_id: a.new_lease.id, reason: 'done' }, callerFor('worker', { worker_id: 'w-1' }));
    const judged = await call('task.evaluate', { task_id: made.id });
    assert.deepStrictEqual([judged.state, judged.results.uncommitted], ['done', true]);
    commit(tree, 'as judged');
    const row = await call('integration.merge', { task_ids: [made.id], into: 'belay/integrate/test-run', repo });
    assert.deepStrictEqual([row.merged.map((m) => m.task_id), row.left_out], [[made.id], null]);
    assert.ok(seen.reads > 0, 'the system config was read through this test\'s file');
  } finally { store.close(); }
});

// A repository with no line-ending setting of its own, so its trees are checked out as the system says, and its file touched: git then
// compares the content, as it does by itself in a tree that was just made.
const touch = (file) => { const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later); };
function plainRepo(dir) {
  const repo = makeRepo(dir);
  write(repo, 'stored-crlf.txt', 'one\r\ntwo\r\n'); // stored with CRLF: the repository's autocrlf=false is still on
  commit(repo, 'a file stored with CRLF');
  git(repo, 'config', '--unset', 'core.autocrlf');
  return repo;
}

test('files_within_owned: files checked out with the system\'s CRLF are not the task\'s changes; a stored change of line endings outside is', async (t) => {
  const { dir } = withSystem(t);
  const store = new Store(`${dir}/memory.db`);
  try {
    const repo = plainRepo(dir);
    const E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
    const call = (method, args, caller = callerFor('orchestrator')) => E.handle(method, { caller, ...args });
    await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, callerFor('operator'));
    const made = await call('task.create', { spec: 'write src/new.js', files_owned: ['src'], acceptance: { files_within_owned: true } });
    const tree = (await call('task.worktreeCreate', { task_id: made.id })).worktree.path;
    assert.strictEqual(fs.readFileSync(`${tree}/base/keep.txt`, 'utf8'), 'base\r\n', 'checked out as the system says');
    touch(`${tree}/base/keep.txt`);
    write(tree, 'src/new.js', 'x\r\n');
    write(tree, 'stored-crlf.txt', 'one\ntwo\n');
    const bad = await call('task.evaluate', { task_id: made.id });
    assert.deepStrictEqual([bad.results.passed, bad.results.checks[0].detail.outside], [false, ['stored-crlf.txt']]);
    write(tree, 'stored-crlf.txt', 'one\r\ntwo\r\n');
    const good = await call('task.evaluate', { task_id: made.id });
    assert.deepStrictEqual([good.state, good.results.checks[0].detail.changed], ['done', ['src/new.js']]);
  } finally { store.close(); }
});

test('the other statuses belay reads say nothing changed either: note paths, tree snapshots, belay\'s own checkout', async (t) => {
  const { dir, system } = withSystem(t);
  const repo = plainRepo(dir), file = `${repo}/base/keep.txt`;
  fs.rmSync(file);
  const out = spawnSync('git', ['checkout', '--', 'base/keep.txt'], { cwd: repo, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_SYSTEM: system } });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'base\r\n');
  touch(file);
  assert.deepStrictEqual((await core('note-paths.cjs').workerDiff(repo, git(repo, 'rev-parse', 'HEAD'))).paths, []);
  assert.deepStrictEqual((await core('review-tree.cjs').snapshot(repo)).entries, {});
  assert.strictEqual(await require('../../src/cli/run-harness-facts.cjs').dirtyOf(repo), false);
});

test('an unchanged submodule checked out with the system\'s CRLF is clean, though the repository\'s own config says autocrlf=false', async (t) => {
  const { dir, system } = withSystem(t);
  const sub = makeRepo(dir), top = makeRepo(dir);
  const add = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod'], { cwd: top, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_SYSTEM: system } });
  assert.strictEqual(add.status, 0, add.stderr);
  commit(top, 'submodule');
  const file = `${top}/mod/base/keep.txt`;
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'base\r\n', 'the submodule follows the system config');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later); // git now compares the content, not the file's time
  assert.deepStrictEqual(await core('git.cjs').dirtyPaths(top), []);
  write(top, 'mod/base/keep.txt', 'changed\r\n');
  assert.deepStrictEqual(await core('git.cjs').dirtyPaths(top), ['mod'], 'a real change in the submodule is seen');
  assert.strictEqual(git(top, 'config', 'core.autocrlf'), 'false');
});
