'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
require('../helpers/tmp.cjs');
// git-config-programs.test.cjs — belay's hardened git calls run no hook set in git config (hook.<name>) and no filter or diff program named
// in a submodule's own config, nested submodules included; a filter the user's own config defines keeps working. Each control shows
// the plant is live. The config hook is skipped on a git that knows none.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeRepo, git, write, commit } = require('./worktree-helpers.cjs');

const GS = require('../../src/core/git-safe.cjs');
const EV = require('../../src/core/evaluate.cjs');
const { stateOf } = require('../../src/core/judged.cjs');
const { pinHead } = require('../../src/core/tree-guards.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const touch = (file) => { const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later); }; // git then compares the content

// A sandbox that is also the home folder (the developer's own ~/.gitconfig is not read), with a program that leaves a mark by name.
function sandbox(t) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-gitcfg-')));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = process.env.XDG_CONFIG_HOME = dir;
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; fs.rmSync(dir, { recursive: true, force: true }); });
  const marks = `${dir}/marks`;
  fs.mkdirSync(marks);
  fs.writeFileSync(`${dir}/mark.cjs`, "require('fs').writeFileSync(process.argv[2], 'ran'); if (process.argv[3]) process.stdin.pipe(process.stdout);\n");
  const program = (name, pipe = '') => `"${fwd(process.execPath)}" "${dir}/mark.cjs" "${marks}/${name}" ${pipe}`;
  const ran = () => { const l = fs.readdirSync(marks).sort(); for (const f of l) fs.rmSync(`${marks}/${f}`); return l; };
  return { dir, program, ran };
}
const addSubmodule = (repo, from, at) => git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', from, at);
const judged = (tree) => stateOf({ worktree: { path: tree } }, tree);

test('a hook set in the repository\'s config does not run while belay judges a tree or pins its head', async (t) => {
  const { dir, program, ran } = sandbox(t);
  const repo = makeRepo(dir);
  for (const event of ['post-index-change', 'reference-transaction']) {
    git(repo, 'config', `hook.on-${event}.command`, program(event));
    git(repo, 'config', `hook.on-${event}.event`, event);
  }
  write(repo, 'new.txt', 'x\n');
  const state = await judged(repo);
  assert.deepStrictEqual([state.uncommitted, state.uncommitted_paths], [true, ['new.txt']], JSON.stringify(state));
  await pinHead({ path: repo, repo }, 'test');
  assert.deepStrictEqual(ran(), [], 'no hook of the config ran');
  git(repo, 'add', '-A'); git(repo, 'update-ref', 'refs/belay/control', 'HEAD');
  if (!ran().length) t.skip('this git runs no hook from its config');
});

test('a filter and a diff program in a submodule\'s own config, nested or not, do not run in belay\'s status, diff or judging', async (t) => {
  const { dir, program, ran } = sandbox(t);
  const deep = makeRepo(dir), mid = makeRepo(dir), top = makeRepo(dir);
  addSubmodule(mid, deep, 'deep'); commit(mid, 'deep');
  addSubmodule(top, mid, 'mod');
  git(top, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
  commit(top, 'mod');
  for (const [sub, name] of [[`${top}/mod`, 'mid'], [`${top}/mod/deep`, 'deep']]) {
    fs.appendFileSync(path.resolve(sub, git(sub, 'rev-parse', '--git-path', 'info/attributes')), `*.txt filter=${name}\n`);
    git(sub, 'config', `filter.${name}.clean`, program(name, 'pipe'));
    touch(`${sub}/base/keep.txt`);
  }
  git(top, 'config', 'diff.submodule', 'diff');
  git(`${top}/mod`, 'config', 'diff.external', program('external'));
  write(top, 'new.txt', 'x\n');
  const status = await GS.safeGit(['status', '--porcelain'], top, 60000, { lineEndings: true });
  assert.deepStrictEqual([status.exit_code, status.stdout.trim()], [0, '?? new.txt'], status.stderr || status.spawn_error);
  assert.deepStrictEqual((await judged(top)).uncommitted_paths, ['new.txt']);
  write(`${top}/mod`, 'base/keep.txt', 'changed\n');
  const diff = await GS.safeGit(['diff', '--no-ext-diff', '--no-textconv', '--name-only', 'HEAD'], top, 60000, { lineEndings: true });
  assert.strictEqual(diff.stdout.trim(), 'mod', 'a real change in the submodule is seen');
  const patch = await GS.safeGit(['diff', '--no-ext-diff', '--no-textconv', 'HEAD'], top, 60000, { lineEndings: true });
  assert.strictEqual(patch.exit_code, 0, patch.stderr);
  assert.deepStrictEqual(ran(), [], 'no program a submodule names ran');
  touch(`${top}/mod/deep/base/keep.txt`);
  spawnSync('git', ['diff', '--no-ext-diff', 'HEAD'], { cwd: top, windowsHide: true });
  assert.deepStrictEqual(ran(), ['deep', 'external', 'mid'], 'the control: a plain diff runs all three');
});

test('a submodule folder with a damaged .git ends in git\'s own error, not in a search without end', async (t) => {
  const { dir } = sandbox(t);
  const sub = makeRepo(dir), top = makeRepo(dir);
  addSubmodule(top, sub, 'mod'); commit(top, 'mod');
  fs.rmSync(`${top}/mod/.git`); write(top, 'mod/.git/HEAD', 'ref: refs/heads/main\n');
  const real = EV.runCommand;
  let calls = 0;
  EV.runCommand = (...a) => { calls += 1; return calls > 12 ? Promise.resolve({ executable: false, exit_code: null, stdout: '', stderr: '', spawn_error: 'too many git calls' }) : real(...a); };
  t.after(() => { EV.runCommand = real; });
  const r = await GS.safeGit(['status', '--porcelain'], top, 60000, { lineEndings: true });
  assert.strictEqual(r.exit_code, 128, `${r.spawn_error} after ${calls} calls`);
});

test('a squash that moved a submodule reads as landed whatever the user\'s diff.submodule says', async (t) => {
  const { dir } = sandbox(t);
  const sub = makeRepo(dir), top = makeRepo(dir);
  addSubmodule(top, sub, 'mod'); commit(top, 'mod');
  const move = (n) => { write(`${top}/mod`, 'n.txt', `${n}\n`); git(`${top}/mod`, 'add', '-A'); git(`${top}/mod`, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', `n ${n}`); write(top, 'base/keep.txt', `${n}\n`); commit(top, `move ${n}`); };
  git(top, 'checkout', '-qb', 'task'); move(1);
  const head = git(top, 'rev-parse', 'HEAD');
  git(top, 'checkout', '-q', 'main'); git(top, 'merge', '-q', '--squash', 'task'); git(top, 'commit', '-qm', 'squash');
  move(2); // the ref changed the same file since, so only the patch can say it
  fs.writeFileSync(`${dir}/.gitconfig`, '[diff]\n\tsubmodule = log\n');
  assert.deepStrictEqual(await require('../../src/core/landed.cjs').landed(top, 'main', head), { landed: true, how: 'patch' });
});

test('a filter the user\'s own config defines keeps working when a repository or a submodule names it again', async (t) => {
  const { dir, program, ran } = sandbox(t);
  const own = program('user', 'pipe');
  fs.writeFileSync(`${dir}/.gitconfig`, `[filter "big"]\n\tclean = ${JSON.stringify(own)}\n\trequired = true\n`);
  const sub = makeRepo(dir), top = makeRepo(dir);
  addSubmodule(top, sub, 'mod');
  write(top, '.gitattributes', '*.bin filter=big\n'); write(top, 'a.bin', 'a\n');
  git(top, 'config', 'filter.big.clean', 'cat'); // so the fixture's own commit needs no user config
  commit(top, 'all');
  git(top, 'config', 'filter.big.clean', program('repository', 'pipe'));
  git(`${top}/mod`, 'config', 'filter.big.clean', program('submodule', 'pipe'));
  touch(`${top}/a.bin`);
  const status = await GS.safeGit(['status', '--porcelain'], top, 60000, { lineEndings: true });
  assert.deepStrictEqual([status.exit_code, status.stdout.trim()], [0, ''], status.stderr || status.spawn_error);
  assert.deepStrictEqual(ran(), ['user'], 'the user\'s command ran, not the repository\'s or the submodule\'s');
  git(`${top}/mod`, 'config', 'filter.big.process', program('process')); // one the user's config has not: it cannot be unset, so the filter is off
  const off = await GS.safeGit(['status', '--porcelain'], top, 60000, { lineEndings: true });
  assert.deepStrictEqual([off.exit_code, ran()], [0, []], off.stderr);
});
