'use strict';
// long-paths.test.cjs — a repository with a tracked path that, inside an integration worktree named after the whole branch, passes
// Windows' 260 characters. belay names the folder short, passes core.longpaths=true to the git it runs (per command, never into a
// config), and names git's own cause when a `worktree add` still fails. Every repository is a throwaway one with core.longpaths set
// false in its own config, so no global or system git config decides the result.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, rejectsCode, stageRuns } = require('./worktree-helpers.cjs');
const { integrationPath } = require('../../src/core/methods-integration.cjs');
const H = require('../../src/core/git-hooks.cjs');
const G = require('../../src/core/git.cjs');

const { openCore } = core('index.cjs');
const WIN = process.platform === 'win32';
const RUN = '1937f03e-26b5-47c4-a6f7-248c8e3d0f33';
const OLD = (repo) => `${repo}.worktrees/integrate-belay-integrate-${RUN}`;

let dir, orch, op;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  await stageRuns(`${dir}/data`, [RUN]); // after the run it merges for: this also lets that run merge into another run's branch
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
});
after(async () => { await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true });
// A repository whose tracked file `rel` is `want` characters long, added by plumbing (the index and a commit; no file is written).
function longRepo(rel) {
  const repo = makeRepo(dir);
  git(repo, ['config', 'core.longpaths', 'false']);
  const sha = git(repo, ['hash-object', '-w', '--stdin'], 'x\n').stdout.trim();
  assert.strictEqual(git(repo, ['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`]).status, 0);
  assert.strictEqual(git(repo, ['commit', '-q', '-m', 'long path']).status, 0);
  return repo;
}
// A relative path of exactly `n` characters in directories of at most 50.
function relOf(n) {
  let rel = '';
  while (rel.length < n) rel += `${rel ? '/' : ''}${'d'.repeat(Math.min(50, n - rel.length - (rel ? 1 : 0)))}`;
  return rel.slice(0, n);
}
// The length of the whole path of a file in the new integration folder is `total`; the old folder name adds the difference.
const relFor = (repo, total) => relOf(total - integrationPath(repo, `belay/integrate/${RUN}`, () => false).length - 1);

test('the integration folder is short, unique per run, and bounded for any branch name', () => {
  const repo = 'C:/p/belay';
  assert.strictEqual(integrationPath(repo, `belay/integrate/${RUN}`, () => false), 'C:/p/belay.worktrees/integrate-1937f03e');
  const taken = new Set(['C:/p/belay.worktrees/integrate-1937f03e']);
  assert.strictEqual(integrationPath(repo, `belay/integrate/${RUN}`, (p) => taken.has(p)), 'C:/p/belay.worktrees/integrate-1937f03e-26b5-47', 'a taken folder is never reused');
  assert.strictEqual(integrationPath(repo, 'main', () => false), 'C:/p/belay.worktrees/integrate-main');
  const long = integrationPath(repo, `release/${'x'.repeat(80)}`, () => false);
  assert.ok(long.length <= 'C:/p/belay.worktrees/'.length + 10 + 24 + 9, long);
  assert.notStrictEqual(integrationPath(repo, `release/${'x'.repeat(80)}a`, () => false), long, 'two long names differ');
});

test('an odd run id never makes an invalid folder name, and a folder git still lists is not reused', () => {
  const { isPathId } = require('../../src/core/path-id.cjs');
  for (const id of ['run-0.4.1', 'release.1', 'a.', 'x-', 'ab..cd', 'a'.repeat(70), '1.0.0.0.0.0.0.0.0']) {
    const p = integrationPath('C:/p/belay', `belay/integrate/${id}`, () => false);
    const name = p.split('/').pop();
    assert.ok(isPathId(name), `${id} -> ${name}`);
    assert.ok(name.startsWith('integrate-'));
  }
  assert.strictEqual(integrationPath('C:/p/belay', 'belay/integrate/run-0.4.1', () => false), 'C:/p/belay.worktrees/integrate-run-0.4');
  assert.strictEqual(integrationPath('C:/p/belay', 'belay/integrate/release.1', () => false), 'C:/p/belay.worktrees/integrate-release');
  const listed = new Set(['C:/p/belay.worktrees/integrate-run-0.4']);
  assert.notStrictEqual(integrationPath('C:/p/belay', 'belay/integrate/run-0.4.1', (q) => listed.has(q)), 'C:/p/belay.worktrees/integrate-run-0.4');
});

test('fixture: the old folder name passes the limit and the new one does not (plain git, no flag)', { skip: !WIN && 'the 260 limit is Windows' }, () => {
  const repo = longRepo('placeholder');
  const rel = relFor(repo, 250);
  const real = longRepo(rel);
  const fresh = integrationPath(real, `belay/integrate/${RUN}`, () => false);
  assert.ok(`${OLD(real)}/${rel}`.length > 260 && `${fresh}/${rel}`.length < 260, 'the fixture straddles the limit');
  assert.notStrictEqual(git(real, ['worktree', 'add', '--detach', '--', OLD(real), 'HEAD']).status, 0, 'the old name fails');
  assert.strictEqual(git(real, ['worktree', 'add', '--detach', '--', fresh, 'HEAD']).status, 0, 'the short name succeeds with plain git');
});

test('belay makes, merges in and removes the integration tree on a path that fails with plain git', { skip: !WIN && 'the 260 limit is Windows' }, async () => {
  const probe = longRepo('placeholder');
  const repo = longRepo(relFor(probe, 250));
  const t = await orch.task.create({ id: 'lp1', spec: 'add a file', acceptance: { commands: [{ argv: [process.execPath, '-e', '0'] }] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  fs.writeFileSync(`${w.path}/added.txt`, 'a\n');
  assert.strictEqual(git(w.path, ['-c', 'core.longpaths=true', 'add', '-A']).status, 0);
  assert.strictEqual(git(w.path, ['-c', 'core.longpaths=true', 'commit', '-q', '-m', 'task']).status, 0);
  await orch.task.evaluate({ task_id: t.id });
  const m = await orch.integration.merge({ task_ids: [t.id], into: `belay/integrate/${RUN}` });
  assert.strictEqual(m.state, 'evaluated', JSON.stringify(m.error || m));
  assert.strictEqual(m.worktree, `${repo}.worktrees/integrate-1937f03e`, 'the short folder');
  assert.ok(fs.existsSync(`${m.worktree}/added.txt`));
  assert.strictEqual(git(repo, ['config', '--get', 'core.longpaths']).stdout.trim(), 'false', 'no config of the repository was edited');
  const gone = await op.integration.remove({ id: m.id });
  assert.ok(gone.removed_at, 'the row records the removal');
  assert.ok(!fs.existsSync(m.worktree), 'and the folder is gone');
  await op.task.worktreeRemove({ task_id: t.id, force: true });
});

test('an integration tree an older belay made under the long name is still found and merged in', async () => {
  const repo = longRepo(relOf(150));
  const t = await orch.task.create({ id: 'lp2', spec: 'add a file', acceptance: { commands: [{ argv: [process.execPath, '-e', '0'] }] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  fs.writeFileSync(`${w.path}/added2.txt`, 'a\n');
  git(w.path, ['add', '-A']);
  git(w.path, ['commit', '-q', '-m', 'task']);
  await orch.task.evaluate({ task_id: t.id });
  const into = `belay/integrate/${RUN}`;
  const added = git(repo, ['-c', 'core.longpaths=true', 'worktree', 'add', '-b', into, '--', OLD(repo), 'main']);
  assert.strictEqual(added.status, 0, added.stderr); // what an older belay left
  const m = await orch.integration.merge({ task_ids: [t.id], into });
  assert.strictEqual(m.state, 'evaluated', JSON.stringify(m.error || m));
  assert.strictEqual(m.worktree, OLD(repo), 'found by its branch, under the old name');
});

test('a worktree add that still fails carries the line of git that names the cause', async () => {
  const repo = longRepo(`${'e'.repeat(260)}`); // one component over the 255 a file name may have: no flag can make it
  const to = `${repo}.worktrees/over`;
  const e = await rejectsCode(H.mustAdd(repo, ['worktree', 'add', '--detach', '--', to, 'HEAD'], 'the worktree could not be added'), 'E_GIT');
  assert.doesNotMatch(e.message, /: Preparing worktree[^\n]*$/, 'not the progress line');
  assert.match(e.message, /(error|fatal): .*(Filename too long|Invalid argument|unable to create)/i);
  const synthetic = G.failure({ argv: ['git', 'worktree', 'add'], exit_code: 128, cwd: 'x', stderr: "Preparing worktree (new branch 'b')\nerror: unable to create file a/b: Filename too long\nfatal: Could not reset index file to revision 'HEAD'." }, 'x');
  assert.match(synthetic.message, /error: unable to create file a\/b: Filename too long/);
  assert.doesNotMatch(synthetic.message, /Preparing worktree/);
});
