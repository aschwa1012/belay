'use strict';
// long-paths-env.test.cjs — a tree belay makes may hold files past Windows' 260 characters (belay's own git carries core.longpaths per
// command). A worker's own git must read it the same way, or its `git add -A` stages the deletion of every long file. The launch
// environment and the commands belay runs carry core.longpaths=true through GIT_CONFIG_COUNT/KEY_n/VALUE_n (no config file is written).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');
const { withLongPaths } = require('../../src/core/long-paths.cjs');
const { buildEnv } = require('../../src/run/env.cjs');

const { openCore } = core('index.cjs');
const WIN = process.platform === 'win32';
let dir, orch, op;

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
});
after(async () => { await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const git = (cwd, args, env, input) => spawnSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true });
const relOf = (n) => { let rel = ''; while (rel.length < n) rel += `${rel ? '/' : ''}${'d'.repeat(Math.min(50, n - rel.length - (rel ? 1 : 0)))}`; return rel.slice(0, n); };
// The environment a test's own git runs in: this process's, without any GIT_CONFIG_* of the host, so no host setting decides.
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG/i.test(k)));

function longRepo(rel) {
  const repo = makeRepo(dir);
  git(repo, ['config', 'core.longpaths', 'false'], clean());
  const sha = git(repo, ['hash-object', '-w', '--stdin'], clean(), 'x\n').stdout.trim();
  assert.strictEqual(git(repo, ['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`], clean()).status, 0);
  assert.strictEqual(git(repo, ['commit', '-q', '-m', 'long path'], clean()).status, 0);
  return repo;
}

test('the setting is appended after the entries an environment already carries, once', () => {
  assert.deepStrictEqual(withLongPaths({}), { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true' });
  const two = withLongPaths({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_VALUE_1: '2', PATH: 'p' });
  assert.strictEqual(two.GIT_CONFIG_COUNT, '3');
  assert.deepStrictEqual([two.GIT_CONFIG_KEY_0, two.GIT_CONFIG_KEY_1, two.GIT_CONFIG_KEY_2, two.GIT_CONFIG_VALUE_2], ['a.b', 'c.d', 'core.longpaths', 'true']);
  assert.deepStrictEqual(withLongPaths(two), two, 'applying it twice changes nothing');
  assert.strictEqual(withLongPaths({ GIT_CONFIG_COUNT: 'junk' }).GIT_CONFIG_KEY_0, 'core.longpaths');
});

test('every launch gets it, and appends to an entry the allow list let through', () => {
  for (const o of [{}, { substrate: 'codex' }, { orchestrator: true }, { interactive: true }]) {
    const e = buildEnv({ PATH: 'p' }, o);
    assert.deepStrictEqual([e.GIT_CONFIG_COUNT, e.GIT_CONFIG_KEY_0, e.GIT_CONFIG_VALUE_0], ['1', 'core.longpaths', 'true']);
  }
  const e = buildEnv({ PATH: 'p', BELAY_ENV_ALLOW: 'GIT_CONFIG_COUNT,GIT_CONFIG_KEY_0,GIT_CONFIG_VALUE_0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.y', GIT_CONFIG_VALUE_0: '1' });
  assert.deepStrictEqual([e.GIT_CONFIG_COUNT, e.GIT_CONFIG_KEY_0, e.GIT_CONFIG_KEY_1, e.GIT_CONFIG_VALUE_1], ['2', 'x.y', 'core.longpaths', 'true']);
  assert.strictEqual(buildEnv({ PATH: 'p', GIT_CONFIG_COUNT: '5' }).GIT_CONFIG_COUNT, '1', 'an entry the allow list drops is not carried');
});

test('a worker-environment git sees a clean tree and commits only its own change', { skip: !WIN && 'the 260 limit is Windows' }, async () => {
  const probe = longRepo('placeholder');
  const rel = relOf(268 - `${probe}.worktrees/lpe1`.length - 1);
  const repo = longRepo(rel);
  const t = await orch.task.create({ id: 'lpe1', spec: 'add a file', acceptance: { commands: [{ argv: [process.execPath, '-e', "const o=require('child_process').execFileSync('git',['status','--porcelain'],{encoding:'utf8'});process.exit(o.trim()?1:0)"] }] } });
  const made = await op.task.worktreeCreate({ task_id: t.id, repo });
  const w = made.worktree;
  assert.match(w.long_paths, /past the Windows limit.*outside belay needs core\.longpaths=true/, 'the record says so');
  const worker = buildEnv(process.env, { cwd: w.path, workerId: 'w-lp' });
  assert.strictEqual(git(w.path, ['status', '--porcelain'], worker).stdout, '', 'clean under the launch environment');
  fs.writeFileSync(`${w.path}/added.txt`, 'a\n');
  assert.strictEqual(git(w.path, ['add', '-A'], worker).status, 0);
  assert.strictEqual(git(w.path, ['commit', '-q', '-m', 'task'], worker).status, 0);
  assert.strictEqual(git(w.path, ['show', '--name-status', '--format=', 'HEAD'], worker).stdout.trim(), 'A\tadded.txt', 'only its own change');
  const done = await orch.task.evaluate({ task_id: t.id });
  assert.strictEqual(done.results.checks[0].passed, true, 'the acceptance command sees the same clean tree');
  const got = (await orch.task.get({ task_id: t.id })).worktree;
  assert.ok(got.long_paths);
});

test('a tree without long paths carries no such note', async () => {
  const repo = makeRepo(dir);
  const t = await orch.task.create({ id: 'lpe2', spec: 'x', acceptance: { files_within_owned: true } });
  const made = await op.task.worktreeCreate({ task_id: t.id, repo });
  assert.ok(!('long_paths' in made.worktree));
});
