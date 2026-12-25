'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
require('../helpers/locked-default.cjs'); // about the locked launch: a pass worker starts in its task's tree (coder-tree.test.cjs)
// launch-home.test.cjs — proposed ADR 0089 piece 1 over the fakes (no real session has been launched this way: see the proposed amendment):
// a Claude Code worker with a task in its own tree starts in a home folder belay made (<data>/workers/<id>/home), with the folder that holds
// the trees added through --add-dir; a restart, a resume and an adoption start in the same home; the worker's row says so; the gate refuses a session
// whose system/init names another cwd; a Codex worker, a taskless spawn and a review whose spawn names no reviewed tree start exactly where they always did.
// A Claude Code reviewer of a work in its own tree starts in a home folder too.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const L = require('../../src/run/launch.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').replace(/\\/g, '/');
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');
const same = (a, b) => fwd(a).toLowerCase() === fwd(b).toLowerCase();

// <root>/data, <root>/trees/<task>: two task trees under one folder, the way a run's trees sit.
function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-launch-home-'));
  const trees = fwd(path.join(root, 'trees'));
  for (const t of ['t1', 't2']) fs.mkdirSync(`${trees}/${t}`, { recursive: true });
  fs.writeFileSync(`${trees}/t1/CLAUDE.md`, 'RULES OF TREE ONE');
  return { root, data: fwd(path.join(root, 'data')), trees, t1: `${trees}/t1`, t2: `${trees}/t2` };
}
const cleanup = (sb) => { try { fs.rmSync(sb.root, { recursive: true, force: true }); } catch { /* temp dir */ } };

// The fake core, answering task.get with a task that has its own tree (or a review task, or none).
function coreFor(sb, tasks) {
  const core = createFakeCore();
  const get = core.task.get;
  core.task.get = async (a) => (tasks[a.task_id] ? { ...(await get(a)), ...tasks[a.task_id] } : get(a));
  return core;
}
const work = (tree) => ({ worktree: { path: tree, branch: 'b', repo: 'r' }, acceptance: { commands: [] } });
const mgr = (sb, core, runId = 'run-home') => createRunManager({ core, dataDir: sb.data, runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
const receipt = (sb, id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'argv.json'), 'utf8')).spec;
const after = (args, flag) => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
const rowOf = (core, id) => core.rowsFor(id).slice(-1)[0];
const home = (sb, id) => `${sb.data}/workers/${id}/home`;

test('a Claude Code worker with a task in its own tree starts in its home folder, with the trees folder added, and its row says so', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1) });
  const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'T1', prompt: 'build it', worker_id: 'w-home' });
    const spec = receipt(sb, 'w-home');
    assert.ok(same(spec.cwd, home(sb, 'w-home')), `cwd is the home: ${spec.cwd}`);
    assert.ok(fs.statSync(home(sb, 'w-home')).isDirectory());
    assert.ok(same(after(spec.args, '--add-dir'), sb.trees), `--add-dir is the folder that holds the trees: ${after(spec.args, '--add-dir')}`);
    assert.ok(!fwd(spec.cwd).startsWith(`${sb.trees}/`), 'the home is in no tree');
    assert.ok(same(rowOf(core, 'w-home').worktree, home(sb, 'w-home')), 'the worker row names the home as its folder');
    const check = core.callsTo('task.assign').find((c) => c.args.check_only);
    assert.ok(check && same(check.args.worktree, home(sb, 'w-home')) && check.args.substrate === 'claude-code', `the spawn-time check asks for the worker it starts: ${JSON.stringify(check && check.args)}`);
    // the worker's own settings exclude the instruction files of the tree and its ancestors; the tree's CLAUDE.md arrives as the spawn-time copy
    const settings = JSON.parse(fs.readFileSync(`${sb.data}/workers/w-home/settings.json`, 'utf8'));
    assert.ok(settings.claudeMdExcludes.includes(`${sb.t1}/CLAUDE.md`), 'the tree\'s own CLAUDE.md is excluded');
    // a sibling tree under the added folder is not the worker's own: its instruction files are excluded by pattern too (whether Claude Code honours the pattern is not measured)
    const hit = (f) => settings.claudeMdExcludes.some((g) => path.matchesGlob(f, g));
    for (const f of [`${sb.t2}/CLAUDE.md`, `${sb.t2}/CLAUDE.local.md`, `${sb.t2}/.claude/CLAUDE.md`, `${sb.t2}/.claude/rules/a.md`, `${sb.trees}/never-made/CLAUDE.md`]) assert.ok(hit(f), `${f} is excluded`);
    assert.ok(!hit(`${sb.t2}/src/code.js`), 'only instruction files');
    assert.strictEqual(fs.readFileSync(after(spec.args, '--append-system-prompt-file'), 'utf8'), 'RULES OF TREE ONE', "the tree's CLAUDE.md, copied at spawn");
    assert.ok(spec.args.indexOf('--add-dir') < spec.args.indexOf('--tools'), 'the variadic flag ends at the next flag');
  } finally { await m.shutdown(); cleanup(sb); }
});

test('a restart and a resume start in the same home, with the same --add-dir', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1) });
  const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'T1', prompt: 'build it', worker_id: 'w-rs' });
    const first = receipt(sb, 'w-rs');
    await m.restart({ worker_id: 'w-rs' });
    const second = receipt(sb, 'w-rs');
    assert.ok(second.args.includes('--resume'), 'the second launch resumes the session');
    assert.ok(same(second.cwd, first.cwd) && same(second.cwd, home(sb, 'w-rs')), `the restart's cwd is the home: ${second.cwd}`);
    assert.deepStrictEqual(second.args.slice(second.args.indexOf('--add-dir'), second.args.indexOf('--tools')), first.args.slice(first.args.indexOf('--add-dir'), first.args.indexOf('--tools')));
    assert.ok(same(rowOf(core, 'w-rs').worktree, home(sb, 'w-rs')));
  } finally { await m.shutdown(); cleanup(sb); }
});

test('a worker adopted by another manager is relaunched in its home with the trees folder again', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1) });
  const m = mgr(sb, core);
  let m2 = null;
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'T1', prompt: 'build it', worker_id: 'w-ad' });
    await m.stop({ worker_id: 'w-ad' });
    m2 = mgr(sb, core);
    await m2.restart({ worker_id: 'w-ad' });
    const spec = receipt(sb, 'w-ad');
    assert.ok(same(spec.cwd, home(sb, 'w-ad')), `an adopted worker starts in its home: ${spec.cwd}`);
    assert.ok(same(after(spec.args, '--add-dir'), sb.trees), 'and gets the trees folder again');
    assert.ok(spec.args.includes('--resume'));
  } finally { if (m2) await m2.shutdown(); await m.shutdown(); cleanup(sb); }
});

test('what is not a Claude Code worker with a task in its own tree starts in the folder it was given', async () => {
  const sb = sandbox();
  const review = { acceptance: { verdict: true }, worktree: { path: sb.t1 } }; // a review row that names no task it judges: nothing says which tree is the reviewed one
  const core = coreFor(sb, { T1: work(sb.t1), R1: review });
  const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t2, prompt: 'no task', worker_id: 'w-none' }); // an explicit worktree and no task: the folder it was told
    await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'R1', prompt: 'review', worker_id: 'w-rev' });
    await m.spawn({ substrate: 'codex', worktree: sb.t1, task_id: 'T1', prompt: 'codex build', worker_id: 'cx-1' });
    for (const [id, tree] of [['w-none', sb.t2], ['w-rev', sb.t1], ['cx-1', sb.t1]]) {
      const spec = receipt(sb, id);
      assert.ok(same(spec.cwd, tree), `${id} starts in ${tree}: ${spec.cwd}`);
      assert.ok(!spec.args.includes('--add-dir'), `${id} is given no added folder`);
      assert.ok(same(rowOf(core, id).worktree, tree), `${id}'s row names its folder`);
      assert.ok(!fs.existsSync(home(sb, id)), `${id} has no home`);
    }
    const codex = receipt(sb, 'cx-1');
    assert.strictEqual(codex.args.filter((x) => x === '-C').length, 1);
    assert.ok(same(after(codex.args, '-C'), sb.t1), 'the Codex launch still names its tree with -C');
    const check = core.callsTo('task.assign').find((c) => c.args.check_only && c.args.task_id === 'T1');
    assert.strictEqual(check.args.substrate, undefined, 'a Codex spawn asks no substrate: today\'s folder rule');
    assert.ok(same(check.args.worktree, sb.t1));
  } finally { await m.shutdown(); cleanup(sb); }
});

// A review task as the core writes it: no tree of its own, `depends_on` the work it judges. The spawn names the reviewed work's tree as its folder.
const reviewOf = (...deps) => ({ acceptance: { verdict: true }, depends_on: deps });

test('a Claude Code reviewer of a work in its own tree starts in its home folder with the trees folder added', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1), R1: reviewOf('T1') });
  const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'R1', prompt: 'review it', worker_id: 'w-rv' });
    const spec = receipt(sb, 'w-rv');
    assert.ok(same(spec.cwd, home(sb, 'w-rv')), `the reviewer's cwd is its home, not the tree: ${spec.cwd}`);
    assert.ok(same(after(spec.args, '--add-dir'), sb.trees), 'the folder that holds the trees is added');
    assert.ok(same(rowOf(core, 'w-rv').worktree, home(sb, 'w-rv')), 'its row names the home as its folder');
    const check = core.callsTo('task.assign').find((c) => c.args.check_only && c.args.task_id === 'R1');
    assert.ok(check && same(check.args.worktree, home(sb, 'w-rv')) && check.args.substrate === 'claude-code', 'the spawn-time check asks for the folder it starts in');
    const settings = JSON.parse(fs.readFileSync(`${sb.data}/workers/w-rv/settings.json`, 'utf8'));
    assert.ok(settings.claudeMdExcludes.includes(`${sb.t1}/CLAUDE.md`), "the reviewed tree's own instruction file is excluded");
    await m.restart({ worker_id: 'w-rv' });
    const again = receipt(sb, 'w-rv');
    assert.ok(again.args.includes('--resume') && same(again.cwd, home(sb, 'w-rv')) && same(after(again.args, '--add-dir'), sb.trees), 'a restart starts in the same home with the same added folder');
  } finally { await m.shutdown(); cleanup(sb); }
});

test('a reviewer spawned in a folder that is not a reviewed work\'s tree starts where it was told', async () => {
  const sb = sandbox();
  const gone = { ...work(sb.t2), worktree: { path: sb.t2, branch: 'b', repo: 'r', removed_at: 1 } };
  const core = coreFor(sb, { T1: work(sb.t1), T2: gone, R1: reviewOf('T1'), R2: reviewOf('T2') });
  const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.t2, task_id: 'R1', prompt: 'review', worker_id: 'w-else' }); // not the tree of the work it judges
    await m.spawn({ substrate: 'claude-code', worktree: sb.t2, task_id: 'R2', prompt: 'review', worker_id: 'w-gone' }); // the judged work's tree was removed
    for (const id of ['w-else', 'w-gone']) {
      const spec = receipt(sb, id);
      assert.ok(same(spec.cwd, sb.t2) && !spec.args.includes('--add-dir') && !fs.existsSync(home(sb, id)), `${id} starts in the folder it was given: ${spec.cwd}`);
    }
  } finally { await m.shutdown(); cleanup(sb); }
});

test('the Claude Code argv of a launch with no home is what it was: no added folder, hygiene settings unchanged', () => {
  const base = { workerId: 'w', mcpJsonPath: 'm.json', settingsPath: 's.json' };
  const plain = L.claudeLaunchArgv(base);
  assert.deepStrictEqual(L.claudeLaunchArgv({ ...base, addDirs: [] }), plain);
  assert.deepStrictEqual(L.claudeLaunchArgv({ ...base, addDirs: null }), plain);
  const a = L.workerSettings([], { cwd: 'C:/x/home' });
  assert.deepStrictEqual(L.workerSettings([], { cwd: 'C:/x/home', extraDirs: null }), a);
  const withDir = L.claudeLaunchArgv({ ...base, addDirs: ['C:/x/trees'] });
  assert.deepStrictEqual(withDir.slice(withDir.indexOf('--add-dir'), withDir.indexOf('--add-dir') + 2), ['--add-dir', 'C:/x/trees']);
});

test('a session whose system/init reports another cwd than its home fails the launch, naming it; the same init in a launch with no home passes', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1) });
  const m = mgr(sb, core);
  process.env.FAKE_SURFACE = 'wrong-cwd';
  try {
    await assert.rejects(
      () => m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'T1', prompt: 'build it', worker_id: 'w-bad' }),
      (e) => { assert.strictEqual(e.code, 'E_NO_READY'); assert.match(e.detail.reason, /cwd is "C:\/elsewhere\/not-the-home".*home folder/, e.detail.reason); return true; });
    assert.strictEqual(rowOf(core, 'w-bad').state, 'dead');
    // a worker that was never given a home is held to no cwd (the check is of what belay asked for)
    const r = await m.spawn({ substrate: 'claude-code', worktree: sb.t2, prompt: 'no task', worker_id: 'w-ok' });
    assert.ok(r && r.id === 'w-ok');
  } finally { delete process.env.FAKE_SURFACE; await m.shutdown(); cleanup(sb); }
});

test('the real session start is the folder it was launched in: the fake reports its own cwd and the gate compares it to the home', async () => {
  const sb = sandbox();
  const core = coreFor(sb, { T1: work(sb.t1) });
  const m = mgr(sb, core);
  try {
    const r = await m.spawn({ substrate: 'claude-code', worktree: sb.t1, task_id: 'T1', prompt: 'build it', worker_id: 'w-cwd' });
    assert.strictEqual(r.state, 'running', JSON.stringify(r).slice(0, 300));
    assert.ok(m._worker('w-cwd').pid, 'it started');
  } finally { await m.shutdown(); cleanup(sb); }
});

test('a bare git in a home finds no repository, although the data dir lies inside one (real git); git -C a tree is unaffected', () => {
  require('../helpers/git-env.cjs');
  const cp = require('node:child_process');
  const { buildEnv } = require('../../src/run/env.cjs');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-launch-home-git-'))); // git reports the long form of an 8.3 temp dir (a folder named like RUNNER~1 on a hosted runner)
  try {
    const repo = fwd(path.join(root, 'project'));
    const git = (cwd, env, ...a) => cp.spawnSync('git', a, { cwd, env, encoding: 'utf8', windowsHide: true });
    const plain = { ...process.env };
    fs.mkdirSync(repo, { recursive: true });
    assert.strictEqual(git(repo, plain, 'init', '-q', '.').status, 0);
    assert.strictEqual(git(repo, plain, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init').status, 0);
    const home = `${repo}/.belay/workers/bld-1/home`; const tree = `${repo}/.belay/trees/t1`;
    fs.mkdirSync(home, { recursive: true });
    assert.strictEqual(git(repo, plain, 'worktree', 'add', '-q', '-b', 'belay/t1', tree).status, 0);
    const top = (cwd, env) => { const r = git(cwd, env, 'rev-parse', '--show-toplevel'); return r.status === 0 ? fwd(r.stdout.trim()) : null; };
    assert.ok(same(top(home, plain), repo), 'control: with no ceiling a bare git in the home acts on the project checkout');
    const env = { ...plain, ...buildEnv(plain, { substrate: 'claude-code', cwd: home, workerId: 'bld-1' }) };
    assert.ok(same(env.GIT_CEILING_DIRECTORIES, `${repo}/.belay/workers/bld-1`), env.GIT_CEILING_DIRECTORIES);
    assert.strictEqual(top(home, env), null, 'with the launch environment a bare git in the home finds no repository');
    assert.strictEqual(git(home, env, 'status').status, 128);
    assert.ok(same(top(tree, env), tree), 'a command that names the tree (cwd or -C) works as before');
    assert.ok(same(fwd(git(home, env, '-C', tree, 'rev-parse', '--show-toplevel').stdout.trim()), tree));
    const treeEnv = buildEnv(plain, { substrate: 'claude-code', cwd: tree, workerId: 'bld-1' });
    assert.strictEqual(treeEnv.GIT_CEILING_DIRECTORIES, undefined, 'a worker launched in a tree is unchanged');
    assert.strictEqual(buildEnv(plain, { substrate: 'codex', cwd: tree, workerId: 'bld-1' }).GIT_CEILING_DIRECTORIES, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
