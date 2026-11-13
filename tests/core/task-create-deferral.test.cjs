'use strict';
require('../helpers/tmp.cjs');
// task-create-deferral.test.cjs — which trees a batch task.create may leave to the plan's build step when the call has no time for them (ADR 0062
// amendment): only the tree of an item whose own plan spawns its builder, that repairs nothing and that no item names in tree_of. Every other tree is
// made in the call, first, and the call stops (E_TIMEOUT, nothing written) when there is no time for it. The seam gives the call time for one tree.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const BATCH = core('methods-task-batch.cjs');
const SPAWN = { build: { spawn: { agent_type: 'coder' } } };
let dir, orch, repo, n = 0;
const spec = () => ({ spec: `work ${++n}`, acceptance: { files_within_owned: true } });
const item = (id, more = {}) => ({ id, ...spec(), files_owned: [`${id}/f`], worktree: true, ...more });
const branches = () => git(repo, 'branch', '--list', 'belay/*').split('\n').map((s) => s.replace(/^[*+ ]+/, '').trim()).filter(Boolean);
const rowCount = async () => (await orch.task.list({})).tasks.length;
const oneTree = async (fn) => { let t = 0; BATCH.seam.now = () => (t += 30000); BATCH.seam.budgetMs = 100000; try { return await fn(); } finally { BATCH.seam.now = null; BATCH.seam.budgetMs = null; } };
const shape = (out) => out.tasks.map((r) => [r.id, !!(r.worktree && r.worktree.path), !!r.plan_notice]);

before(async () => {
  process.env.BELAY_TEST_SEAMS = '1';
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await orch.task.create({ id: 'work-1', ...spec(), files_owned: ['work-1/f'] });
});
after(async () => {
  delete process.env.BELAY_TEST_SEAMS;
  await orch.shutdownOwner(); await orch.close(); cleanup(dir);
});

async function stops(tasks) { // no time for the second tree: the call stops and nothing is left behind
  const before0 = [branches(), await rowCount()];
  const e = await oneTree(() => rejectsCode(orch.task.create({ tasks }), 'E_TIMEOUT'));
  assert.strictEqual(e.detail.trees_made, 1);
  assert.deepStrictEqual([branches(), await rowCount()], before0, 'every tree removed, no row written');
}

test('a fix item (repairs) is never deferred, with a plan that spawns or not: no false notice, the call stops', async () => {
  await stops([item('fx-a'), item('fx-b', { repairs: 'work-1', policy: SPAWN })]);
});

test('an item whose plan names its builder, or has none, is never deferred: the call stops', async () => {
  await stops([item('nm-a', { policy: { build: { worker: 'ba' } } }), item('nm-b', { policy: { build: { worker: 'bb' } } })]);
  await stops([item('np-a'), item('np-b')]);
});

test('an item that another names in tree_of is made in the call; the spawn-built item beside it is the one deferred', async () => {
  const mk = (p) => [item(`${p}a`, { policy: SPAWN }), item(`${p}b`, { policy: SPAWN }), { id: `${p}c`, ...spec(), files_owned: [`${p}c/f`], tree_of: `${p}b` }];
  const pv = await orch.task.create({ preview: true, tasks: mk('tp') });
  assert.strictEqual(pv.refused, undefined, 'the preview accepts it');
  const out = await oneTree(() => orch.task.create({ tasks: mk('to') }));
  assert.deepStrictEqual(shape(out), [['toa', false, true], ['tob', true, false], ['toc', true, false]]);
  assert.match(out.tasks[0].plan_notice, /\(1 of the 2 trees asked for fit its time\)/, 'the notice counts the trees made and asked for');
  assert.strictEqual(out.tasks[2].worktree.branch, 'belay/tob','the tree_of item works in the tree of its source');
});

test('the trees no later step can make come first: a ref, then HEAD items with no spawn plan, then the deferrable ones', async () => {
  const head = git(repo, 'rev-parse', 'HEAD');
  const a = await oneTree(() => orch.task.create({ tasks: [item('or-a', { policy: SPAWN }), item('or-b', { policy: SPAWN }), item('or-r', { worktree: head })] }));
  assert.deepStrictEqual(shape(a), [['or-a', false, true], ['or-b', false, true], ['or-r', true, false]], 'the ref item was made, listed last');
  const b = await oneTree(() => orch.task.create({ tasks: [item('og-a', { policy: SPAWN }), item('og-z')] }));
  assert.deepStrictEqual(shape(b), [['og-a', false, true], ['og-z', true, false]], 'the item no later step can make was made, listed last');
});

test('the preview and the call judge one shape: a batch the preview accepts is not refused by the clock for its files', async () => {
  const mk = (p) => [item(`${p}a`), item(`${p}b`, { files_owned: [`${p}-y`] }), item(`${p}c`, { files_owned: [`${p}-y`] })]; // no spawn plan: all three trees are made
  const pv = await orch.task.create({ preview: true, tasks: mk('pv') });
  assert.strictEqual(pv.refused, undefined);
  await stops(mk('pw')); // the clock gives it E_TIMEOUT, never E_FILES_OVERLAP or E_PRECONDITION
  const full = await orch.task.create({ tasks: mk('px') });
  assert.deepStrictEqual(shape(full).map((s) => s[1]), [true, true, true]);
});

test('a zero budget still makes the first tree, as before', async () => {
  BATCH.seam.budgetMs = 0;
  let out; try { out = await orch.task.create({ tasks: ['z0-a', 'z0-b', 'z0-c'].map((id) => item(id, { policy: SPAWN })) }); } finally { BATCH.seam.budgetMs = null; }
  assert.deepStrictEqual(shape(out), [['z0-a', true, false], ['z0-b', false, true], ['z0-c', false, true]]);
});

// The clock decides only E_TIMEOUT: a batch the preview accepts is written, with or without deferral, or refused E_TIMEOUT, never E_FILES_OVERLAP.
const settles = async (mkTasks, label) => {
  const pv = await orch.task.create({ preview: true, tasks: mkTasks(`${label}p`) });
  assert.strictEqual(pv.refused, undefined, 'the preview accepts it');
  await stops(mkTasks(`${label}y`)); // time for one tree: E_TIMEOUT with nothing written, not E_FILES_OVERLAP
  const full = await orch.task.create({ tasks: mkTasks(`${label}x`) });
  assert.strictEqual(full.tasks.length, 3, 'with time for every tree it is written');
  return full;
};

test('a deferred item is not judged against a holder it would not meet with its tree: a no-tree item of the batch on the same file', async () => {
  const mk = (p) => [item(`${p}a`, { policy: SPAWN }), item(`${p}b`, { policy: SPAWN, files_owned: [`${p}-y`] }), { id: `${p}c`, ...spec(), files_owned: [`${p}-y`] }];
  const full = await settles(mk, 'n1');
  assert.ok(full.tasks.some((r) => r.overlaps && r.overlaps.length), 'written with overlaps, as the preview said');
});

test('a deferred item is not judged against a holder it would not meet with its tree: a live task with no tree', async () => {
  await orch.task.create({ id: 'liv-n1c', ...spec(), files_owned: ['n1c-y'] });
  const mk = (p) => [item(`${p}a`, { policy: SPAWN }), item(`${p}b`, { policy: SPAWN, files_owned: ['n1c-y'] }), item(`${p}c`, { policy: SPAWN })];
  await settles(mk, 'nc');
});

test('an item that names a ref is never deferred, with a plan that spawns: no time is E_TIMEOUT, with time its tree is cut from the ref', async () => {
  const ref = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'commit', '--allow-empty', '-m', 'moves HEAD past the ref');
  const mk = (p) => [item(`${p}a`, { policy: SPAWN, worktree: ref }), item(`${p}b`, { policy: SPAWN, worktree: ref })];
  await stops(mk('hr'));
  const out = await orch.task.create({ tasks: mk('hs') });
  assert.deepStrictEqual(shape(out), [['hsa', true, false], ['hsb', true, false]]);
  assert.strictEqual(out.tasks[0].worktree.base_sha, ref);
});
