'use strict';
require('../helpers/git-env.cjs');
// tree-holder.test.cjs — proposed ADR 0089 piece 4 at the core's own sites: "who is in this tree" is the worker whose folder is the
// tree (or under it) OR the holder of the tree's unreleased work lease, defined once in tree-holder.cjs. Checked on a store with
// seeded rows (the definition and the worktree removal's refusal), and through the real core for the merge's "still being worked".

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit } = require('./worktree-helpers.cjs');
const { teardown } = require('../helpers/teardown.cjs');

const { openCore } = core('index.cjs');
const { Store } = core('store.cjs');
const rows = core('rows.cjs');
const TH = core('tree-holder.cjs');
const W = core('methods-worktree.cjs');

const T = 'C:/proj/trees/a', OTHER = 'C:/proj/trees/b', HOME = 'C:/proj/home';
let n = 0;
const task = (s, id, extra = {}) => rows.append(s, 'task', { id, run_id: 'r', spec: id, state: 'assigned', worktree: { path: T, branch: `belay/${id}`, repo: 'C:/proj/repo' }, acceptance: null, ...extra }, 'test');
const worker = (s, id, extra = {}) => rows.append(s, 'worker', { id, run_id: 'r', substrate: 'claude-code', pid: process.pid, state: 'running', worktree: HOME, ...extra }, 'test');
const lease = (s, task_id, holder, extra = {}) => rows.append(s, 'lease', { id: rows.newId(), task_id, run_id: 'r', holder, holder_role: 'worker', granted_at: 1000, expires_at: Date.now() + 60000, ttl_ms: 60000, released_at: null, ...extra }, 'test');
const withStore = (fn) => { const d = sandbox(); const s = new Store(path.join(d, 'memory.db')); try { return fn({ store: s }, s); } finally { s.close(); cleanup(d); } };

test('the definition: a worker is in a tree by its folder, or by holding the tree\'s work lease, and by nothing else', () => withStore((E, s) => {
  worker(s, 'neutral');
  assert.strictEqual(TH.inTree(E, T), null, 'a worker in a neutral home is in no tree');
  worker(s, 'in-folder', { worktree: `${T}/sub` });
  assert.strictEqual(TH.inTree(E, T).id, 'in-folder', 'folder under the tree');
  assert.strictEqual(TH.inTree(E, OTHER), null);
  assert.strictEqual(TH.inTree(E, T, { except: 'in-folder' }), null);
  task(s, 'work');
  lease(s, 'work', 'neutral');
  const h = TH.inTree(E, T, { except: 'in-folder' });
  assert.deepStrictEqual([h.id, h.via, h.lease_task_id], ['neutral', 'lease', 'work'], 'the holder of the unreleased work lease, wherever its folder is');
  assert.strictEqual(TH.inTree(E, OTHER), null);
}));

test('what does not make a worker in a tree: a review lease, a released lease, a stopped holder, a removed or other tree', () => withStore((E, s) => {
  worker(s, 'h1'); worker(s, 'h2'); worker(s, 'h3'); worker(s, 'h4');
  task(s, 'review', { acceptance: { verdict: true } });
  lease(s, 'review', 'h1');
  task(s, 'done-work', { state: 'open' });
  lease(s, 'done-work', 'h2', { released_at: 2000 });
  task(s, 'stopped-work');
  worker(s, 'h3', { state: 'stopped', pid: null });
  lease(s, 'stopped-work', 'h3');
  task(s, 'removed-tree', { worktree: { path: T, branch: 'x', removed_at: 3000 } });
  lease(s, 'removed-tree', 'h4');
  task(s, 'elsewhere', { worktree: { path: OTHER, branch: 'y' } });
  lease(s, 'elsewhere', 'h4');
  assert.strictEqual(TH.inTree(E, T), null);
  assert.strictEqual(TH.inTree(E, OTHER).id, 'h4');
  // an expired lease that was never released still holds: the worker may be in a long tool call
  task(s, 'late'); lease(s, 'late', 'h1', { expires_at: 1 });
  assert.strictEqual(TH.inTree(E, T).id, 'h1');
}));

test('the same definition answers the worktree methods: liveWorkerIn and removeTree refuse a tree whose lease holder works elsewhere', async () => {
  const d = sandbox(); const s = new Store(path.join(d, 'memory.db'));
  try {
    const E = { store: s };
    worker(s, 'holder'); task(s, 'work'); lease(s, 'work', 'holder');
    assert.strictEqual(W.liveWorkerIn(E, T).id, 'holder');
    await assert.rejects(W.removeTree(E, { path: T, junctions: [] }, {}, 'task x'), (e) => e.code === 'E_WORKER_LIVE' && e.detail.worker_id === 'holder' && e.detail.path === T);
    assert.strictEqual(W.liveWorkerIn(E, OTHER), null);
  } finally { s.close(); cleanup(d); }
});

// ---- the merge's "still being worked", through the real core ----
let dir, repo, orch;
before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { await teardown(null, [() => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]); });

test('a forced merge of a task is refused while another task in its tree holds a work lease, whose holder works in a neutral home', async () => {
  const mk = (spec, extra = {}) => orch.task.create({ spec, files_owned: [`m${++n}/${spec}.js`], acceptance: { files_within_owned: true }, ...extra });
  const base = await mk('base');
  const p = (await orch.task.worktreeCreate({ task_id: base.id })).worktree.path;
  write(p, 'm/base.js', 'x\n'); commit(p, 'base work');
  const fix = await mk('sibling', { tree_of: base.id });
  const home = `${dir}/home`; require('node:fs').mkdirSync(home, { recursive: true });
  await orch.worker.write({ id: 'w-home', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-home', worktree: home });
  const a = await orch.task.assign({ task_id: fix.id, worker_id: 'w-home' });
  const force = { task_ids: [base.id], force: true, reason: 'the merge refusal under test', evaluate: false };
  const e = await orch.integration.merge(force).then(() => null, (x) => x);
  assert.ok(e, 'the merge was not refused');
  assert.strictEqual(e.code, 'E_WORKER_LIVE');
  assert.deepStrictEqual([e.detail.worker_id, e.detail.holder_task_id, e.detail.lease_id], ['w-home', fix.id, a.new_lease.id]);
  assert.match(e.message, new RegExp(`worker w-home .* holds lease ${a.new_lease.id} on task ${fix.id}`));
});

test('a lease holder whose process is gone (its row still running) is not in the tree: the removal is not blocked, the merge-side lenient read still names it', async () => {
  const { deadPid } = require('./helpers.cjs');
  const d = sandbox(); const s = new Store(path.join(d, 'memory.db'));
  try {
    const E = { store: s };
    worker(s, 'crashed', { pid: deadPid() }); task(s, 'work'); lease(s, 'work', 'crashed');
    assert.strictEqual(W.liveWorkerIn(E, T), null, 'worktree methods gate a holder as a folder worker is gated');
    assert.strictEqual(TH.inTree(E, T), null);
    assert.strictEqual(TH.leaseHolders(E, T).length, 0, 'a dead pid does not hold the tree for task.assign either');
    worker(s, 'starting', { state: 'starting', pid: null }); task(s, 'w2', { worktree: { path: OTHER, branch: 'y' } }); lease(s, 'w2', 'starting');
    assert.strictEqual(TH.leaseHolders(E, OTHER).length, 1, 'a starting row with no pid yet holds for task.assign');
    assert.strictEqual(W.liveWorkerIn(E, OTHER), null, 'but is not a live process to remove under');
  } finally { s.close(); cleanup(d); }
});
