'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// worktree-path-spelling.test.cjs — a tree path the operator gives is spelled as git spells it before the add, so a path through a
// junction or an 8.3 short name still matches `git worktree list`: the undo of a hook-rejected add finds and removes the tree, and
// the recorded path is the one a later remove or sweep looks for. Real git, real junctions, a real post-checkout hook.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const fwd = (p) => p.split('\\').join('/');
const same = (a, b) => fwd(a).toLowerCase() === fwd(b).toLowerCase();

let dir, orch, op;

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
});

after(async () => {
  await op.close();
  await orch.shutdownOwner();
  await orch.close();
  cleanup(dir);
});

const exists = (rel) => ({ argv: [process.execPath, '-e', `require('fs').accessSync(${JSON.stringify(rel)})`] });
const rejectAll = (repo) => {
  const p = path.join(repo, '.git', 'hooks', 'post-checkout');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, ['#!/bin/sh', 'echo "no new trees today" >&2', 'exit 1', ''].join('\n'), { mode: 0o755 });
  return p;
};
const newTask = () => orch.task.create({ spec: 'x', acceptance: { commands: [exists('a.txt')] } });

// A folder reached through a junction: `<dir>/<name>-real` is the real one, `<dir>/<name>-link` the junction to it.
function junctionParent(name) {
  const real = path.join(dir, `${name}-real`);
  const link = path.join(dir, `${name}-link`);
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, link, 'junction');
  return { real: fwd(fs.realpathSync.native(real)), link: fwd(link) };
}

// A parent folder whose 8.3 short name differs from its long name, or null when the volume makes none.
function shortParent(name) {
  if (process.platform !== 'win32') return null;
  const long = path.join(dir, name);
  fs.mkdirSync(long, { recursive: true });
  const r = spawnSync('cmd', ['/d', '/s', '/c', `"for %I in ("${long}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
  const short = String(r.stdout || '').trim();
  if (r.status !== 0 || !short || short.toLowerCase() === long.toLowerCase()) return null;
  return { real: fwd(fs.realpathSync.native(long)), link: fwd(short) };
}

async function rejectedAddIsUndone(parent) {
  const repo = makeRepo(dir);
  rejectAll(repo);
  const t = await newTask();
  const given = `${parent.link}/tree`;
  const e = await rejectsCode(op.task.worktreeCreate({ task_id: t.id, repo, path: given }), 'E_GIT');
  assert.strictEqual(e.detail.hook, 'post-checkout');
  assert.strictEqual(e.detail.rollback.worktree_removed, true, JSON.stringify(e.detail.rollback));
  assert.strictEqual(e.detail.rollback.kept, undefined);
  assert.strictEqual(fs.existsSync(`${parent.real}/tree`), false, 'the folder is gone');
  assert.strictEqual(git(repo, 'branch', '--list', `belay/${t.id}`), '', 'the branch is gone');
  assert.ok(!git(repo, 'worktree', 'list', '--porcelain').includes('/tree'), 'git lists no tree');
}

test('a path through a junction: a hook-rejected add is undone, folder and branch removed', async () => {
  await rejectedAddIsUndone(junctionParent('rej'));
});

test('a path through an 8.3 short name: a hook-rejected add is undone, folder and branch removed', async (t) => {
  const p = shortParent('a_long_directory_name_for_short_names');
  if (!p) return t.skip('this volume makes no 8.3 short names');
  await rejectedAddIsUndone(p);
});

test('a path through a junction is recorded as git spells it, and a later remove finds the tree', async () => {
  const parent = junctionParent('ok');
  const repo = makeRepo(dir);
  const t = await newTask();
  const row = await op.task.worktreeCreate({ task_id: t.id, repo, path: `${parent.link}/tree`, junction: [] });
  assert.strictEqual(row.worktree.path, `${parent.real}/tree`);
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').split('\n').some((l) => l.startsWith('worktree ') && same(l.slice(9), row.worktree.path)));
  const gone = await op.task.worktreeRemove({ task_id: t.id, delete_branch: true });
  assert.ok(gone.removal && !gone.removal.error, JSON.stringify(gone.removal));
  assert.strictEqual(fs.existsSync(`${parent.real}/tree`), false);
});

test('a path already in git\'s spelling is recorded unchanged', async () => {
  const parent = junctionParent('same');
  const repo = makeRepo(dir);
  const t = await newTask();
  const given = `${parent.real}/tree`;
  const row = await op.task.worktreeCreate({ task_id: t.id, repo, path: given, junction: [] });
  assert.strictEqual(row.worktree.path, given);
});
