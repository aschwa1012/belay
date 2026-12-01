'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// worktree-add-overlap.test.cjs — two task creations with their own worktrees in one repository both succeed, and a collision git
// reports from outside this process is either survived or leaves nothing of the creation behind. The collision is modelled as it
// happens: git has made the new branch, then reads another worktree's file while it is still empty and dies exit 128 with
// "failed to read .git/worktrees/<name>/commondir". The model fails an add exactly when another add of the repository is in flight
// (so it can only fail where two adds overlap), and a creation whose add is refused that way leaves its branch the way git does.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, guarded } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const G = core('git.cjs');
const gtest = guarded(test);
const ACC = { files_within_owned: true };
const MESSAGE = 'Preparing worktree (new branch \'x\')\nfatal: failed to read .git/worktrees/other/commondir: No error';
const isAdd = (args) => args[0] === 'worktree' && args[1] === 'add';

let dir, repo, orch, realRun;
before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  realRun = G.run;
});
after(async () => { G.run = realRun; await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const treesDir = () => path.join(path.dirname(repo), `${path.basename(repo)}.worktrees`);
const folders = () => (fs.existsSync(treesDir()) ? fs.readdirSync(treesDir()) : []);
const branches = () => git(repo, 'branch', '--list', 'belay/*').split('\n').map((l) => l.replace(/^[*+ ]+/, '').trim()).filter(Boolean);
const adminDirs = () => (fs.existsSync(path.join(repo, '.git', 'worktrees')) ? fs.readdirSync(path.join(repo, '.git', 'worktrees')) : []);
const rowIds = async () => (await orch.task.list({})).tasks.map((t) => t.id);

// Wraps `worktree add`: with `hold`, the first add stays inside the call after git is done until a second add has started or `grace`
// ms pass (only a build with no queue ever starts the second; the grace is the bound on a wait that cannot end otherwise).
function model({ failFirst = 0, always = false, hold = false, grace = 1500 } = {}) {
  const state = { adds: 0, active: 0, overlapped: false, refused: 0 };
  let started; const second = new Promise((r) => { started = r; });
  G.run = async (cwd, args, opts) => {
    if (!isAdd(args)) return realRun(cwd, args, opts);
    const n = ++state.adds;
    const collides = always || state.active > 0 || n <= failFirst;
    if (state.active > 0) { state.overlapped = true; started(); }
    state.active++;
    try {
      if (collides) {
        state.refused++;
        const branch = args[args.indexOf('-b') + 1];
        git(repo, 'branch', branch, args[args.length - 1]);
        return { ok: false, exit_code: 128, timed_out: false, stdout: '', stderr: MESSAGE, stderr_tail: MESSAGE, argv: ['git', ...args], cwd };
      }
      const r = await realRun(cwd, args, opts);
      if (hold && n === 1) await Promise.race([second, new Promise((res) => setTimeout(res, grace))]);
      return r;
    } finally { state.active--; }
  };
  return state;
}

gtest('two task creations with trees that overlap in one repository both succeed, one tree at a time', async () => {
  await orch.task.create({ id: 'ov', spec: 'work', acceptance: ACC, files_owned: ['ov.txt'], worktree: true });
  const state = model({ hold: true });
  let made;
  try {
    made = await Promise.all([1, 2].map((n) => orch.task.create({ spec: `fix ov ${n}`, acceptance: ACC, repairs: 'ov', files_owned: [`ov${n}.txt`], worktree: true })));
  } finally { G.run = realRun; }
  assert.deepStrictEqual(made.map((m) => m.id).sort(), ['ov-fix-1', 'ov-fix-2']);
  assert.strictEqual(state.overlapped, false, 'no add began while another was in git');
  assert.strictEqual(state.refused, 0);
  assert.deepStrictEqual(branches().sort(), ['belay/ov', 'belay/ov-fix-1', 'belay/ov-fix-2']);
  for (const m of made) assert.ok(fs.existsSync(m.worktree.path));
});

gtest('a collision from another process is survived by a task creation', async () => {
  const state = model({ failFirst: 1 });
  let row;
  try { row = await orch.task.create({ id: 'sv', spec: 'work', acceptance: ACC, files_owned: ['sv.txt'], worktree: true }); } finally { G.run = realRun; }
  assert.strictEqual(state.adds, 2);
  assert.strictEqual(row.worktree.branch, 'belay/sv');
  assert.ok(fs.existsSync(row.worktree.path));
  assert.ok(branches().includes('belay/sv'));
});

gtest('a collision that never clears fails the creation E_GIT and leaves no row, folder, admin directory or branch of it', async () => {
  const rows = await rowIds(), dirs = adminDirs(), tops = folders(), refs = branches();
  const state = model({ always: true });
  let e;
  try { await orch.task.create({ id: 'nv', spec: 'work', acceptance: ACC, files_owned: ['nv.txt'], worktree: true }); } catch (x) { e = x; } finally { G.run = realRun; }
  assert.ok(e, 'the creation failed');
  assert.strictEqual(e.code, 'E_GIT');
  assert.strictEqual(state.adds, 3);
  assert.match(e.message, /the worktree for task nv could not be added/);
  assert.match(e.message, /tried 3 times/);
  assert.deepStrictEqual(await rowIds(), rows);
  assert.deepStrictEqual(adminDirs(), dirs);
  assert.deepStrictEqual(folders(), tops);
  assert.deepStrictEqual(branches(), refs);
});
