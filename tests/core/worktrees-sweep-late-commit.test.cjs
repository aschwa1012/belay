'use strict';
// The run-end sweep keeps a done task's tree when its branch holds a commit the merge never took. A merge takes the judged commit; commits
// made on the branch afterwards are recorded as left out and never land, so the integration rows alone do not prove the work merged.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit } = require('./worktree-helpers.cjs');

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');

const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
let dir, store, E, repo;
const orch = (run_id = 'test-run') => ({ ...callerFor('orchestrator'), run_id });
const op = () => ({ role: 'operator', run_id: 'cli', pid: process.pid });
const call = (method, args, caller = orch()) => E.handle(method, { caller, ...args });
const sweep = () => call('task.worktreeSweep', { run_id: 'test-run' }, op());
const entry = (list, id) => (list || []).find((x) => x.id === id || (x.task_ids && x.task_ids.includes(id)));

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  store = new Store(`${dir}/memory.db`);
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo });
});
after(() => { store.close(); cleanup(dir); });

let n = 0;
async function doneTask() {
  const t = await call('task.create', { spec: `work ${++n}`, files_owned: [`i${n}.txt`, `j${n}.txt`], acceptance: OK });
  const w = (await call('task.worktreeCreate', { task_id: t.id, repo }, op())).worktree;
  write(w.path, `i${n}.txt`, `${n}\n`);
  commit(w.path, `work ${n}`);
  assert.strictEqual((await call('task.evaluate', { task_id: t.id })).state, 'done');
  return { id: t.id, w, k: n };
}
const merge = (ids) => call('integration.merge', { task_ids: ids, evaluate: false });

test('a done task merged, then a later commit on its branch: the tree is kept and says why', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  write(a.w.path, `j${a.k}.txt`, 'later work\n');
  commit(a.w.path, 'later work, never merged');
  const tip = git(repo, 'rev-parse', `refs/heads/${a.w.branch}`);
  const onIntegration = spawnSync('git', ['merge-base', '--is-ancestor', tip, `refs/heads/${m.into_branch}`], { cwd: repo }).status === 0;
  assert.strictEqual(onIntegration, false, 'setup: the later commit is not on the integration branch');
  const out = await sweep();
  assert.ok(!entry(out.removed, a.id), 'a tree whose branch holds unmerged commits is not removed');
  const kept = entry(out.kept, a.id);
  assert.ok(kept, 'the tree is listed as kept');
  assert.match(kept.detail || '', /not on the run's integration branch/);
  assert.ok(fs.existsSync(a.w.path), 'the tree is still on disk');
  assert.strictEqual(git(repo, 'rev-parse', `refs/heads/${a.w.branch}`), tip, 'the branch is untouched');
});

test('a git error while checking ancestry keeps the tree and says it could not be checked', async () => {
  const G = core('git.cjs');
  const a = await doneTask();
  await merge([a.id]);
  write(a.w.path, `j${a.k}.txt`, 'later work\n');
  commit(a.w.path, 'later work, never merged');
  const real = G.run;
  G.run = async (cwd, args, opts) => (args[0] === 'merge-base' ? { ok: false, argv: ['git', ...args], cwd, exit_code: 128, stdout: '', stderr: 'fatal: boom\n' } : real(cwd, args, opts));
  let out;
  try { out = await sweep(); } finally { G.run = real; }
  const kept = entry(out.kept, a.id);
  assert.ok(kept, 'the tree is kept');
  assert.match(kept.detail, /could not be checked: git merge-base .*exit 128.*boom/);
  assert.doesNotMatch(kept.detail, /holds commits/);
});

test('control: a done task merged with its branch head equal to the merged commit is removed', async () => {
  const a = await doneTask();
  await merge([a.id]);
  const tip = git(repo, 'rev-parse', `refs/heads/${a.w.branch}`);
  const out = await sweep();
  assert.ok(entry(out.removed, a.id), 'the merged tree is removed');
  assert.ok(!fs.existsSync(a.w.path), 'the tree is gone from disk');
  assert.strictEqual(git(repo, 'rev-parse', `refs/heads/${a.w.branch}`), tip, 'the branch stays');
});
