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

test('a worker in its own home folder is in the tree of the task it last handed back while it runs, and in none after it stops', () => withStore((E, s) => {
  const home = 'C:/data/workers/bh/home';
  worker(s, 'bh', { worktree: home, state: 'idle' });
  task(s, 'done-t', { state: 'released', handoff: { by: 'bh' } });
  assert.strictEqual(TH.inTree(E, T).id, 'bh', 'a released live home builder still blocks the tree, as a folder builder did');
  assert.strictEqual(TH.inTree(E, OTHER), null);
  worker(s, 'bh', { worktree: home, state: 'stopped' });
  assert.strictEqual(TH.inTree(E, T), null, 'a stopped one holds nothing');
}));

test('a home worker whose process was started in a tree keeps that folder from being removed while it runs, though its task is in another; the tree may still be given out', () => {
  const d = sandbox(); const s = new Store(path.join(d, 'memory.db'));
  try {
    const E = { store: s }; const fs = require('node:fs'); const dir = path.join(d, 'workers', 'bh');
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home.json'), JSON.stringify({ cwd: T }));
    worker(s, 'bh', { worktree: `${dir}/home`, task_id: 'next' });
    task(s, 'next', { worktree: { path: OTHER, branch: 'y' } });
    assert.deepStrictEqual([TH.inTree(E, T).id, TH.inTree(E, T).via], ['bh', 'process_folder']);
    assert.strictEqual(TH.folderWorkers(E, T).length, 0, 'task.assign is not refused for it');
    worker(s, 'bh', { worktree: `${dir}/home`, task_id: 'next', pid: null, state: 'paused' });
    assert.strictEqual(TH.inTree(E, T), null, 'no process, no hold');
  } finally { s.close(); cleanup(d); }
});

// ---- a worker in its home folder (launch review, finding 2): the standing a tree-launched worker had while its process runs or is parked ----
const { deadPid } = require('./helpers.cjs');
const HOMEW = 'C:/data/workers/bh/home';
const handedBack = (s, by, tree, at, id = `hb-${++n}`) => task(s, id, { state: 'released', worktree: { path: tree, branch: `belay/${id}`, repo: 'C:/proj/repo' }, handoff: { by, at, result: null } });

for (const [what, extra, blocks] of [
  ['released and live (idle, pid alive)', { state: 'idle' }, true],
  ['released, its turn running', { state: 'running' }, true],
  ['released and parked (paused, process ended)', { state: 'paused', pid: null }, true],
  ['stopped', { state: 'stopped', pid: null }, false],
  ['dead', { state: 'dead', pid: null }, false],
  ['forgotten', { state: 'forgotten', pid: null }, false],
  ['its row says running but its pid is gone', { state: 'running', pid: deadPid() }, false],
]) {
  test(`home worker ${what}: ${blocks ? 'is' : 'is not'} in the tree it last handed back, for every site that asks`, async () => {
    const d = sandbox(); const s = new Store(path.join(d, 'memory.db'));
    try {
      const E = { store: s };
      worker(s, 'bh', { worktree: HOMEW, ...extra });
      handedBack(s, 'bh', T, 1000);
      assert.strictEqual(!!TH.inTree(E, T), blocks, 'the definition');
      assert.strictEqual(!!W.liveWorkerIn(E, T), blocks, 'the worktree methods, the sweep and the merge target');
      assert.strictEqual(!!TH.folderWorkers(E, T)[0], blocks, 'task.assign\'s occupancy');
      assert.strictEqual(TH.inTree(E, OTHER), null, 'and in no other tree');
      if (blocks) await assert.rejects(W.removeTree(E, { path: T, junctions: [] }, {}, 'task x'), (e) => e.code === 'E_WORKER_LIVE' && e.detail.worker_id === 'bh' && e.detail.path === T);
    } finally { s.close(); cleanup(d); }
  });
}

test('a home worker stands in the tree of its most recent hand-back, and in none when that tree was removed or it handed nothing back', () => withStore((E, s) => {
  worker(s, 'bh', { worktree: HOMEW, state: 'idle' });
  assert.strictEqual(TH.inTree(E, T), null, 'it handed nothing back');
  handedBack(s, 'bh', T, 1000);
  handedBack(s, 'bh', OTHER, 2000);
  assert.strictEqual(TH.inTree(E, T), null, 'it moved on');
  assert.strictEqual(TH.inTree(E, OTHER).id, 'bh');
  task(s, 'gone', { worktree: { path: 'C:/proj/trees/c', branch: 'x', removed_at: 5 }, handoff: { by: 'bh', at: 3000 } });
  assert.strictEqual(TH.inTree(E, 'C:/proj/trees/c'), null, 'a removed tree holds nobody');
  assert.strictEqual(TH.inTree(E, OTHER).id, 'bh', 'the last hand-back in a tree that still exists');
  assert.strictEqual(TH.inTree(E, OTHER, { except: 'bh' }), null);
  worker(s, 'folder-w', { worktree: `${T}/sub`, state: 'idle' });
  worker(s, 'bh2', { worktree: 'C:/data/workers/bh2/home', state: 'idle' });
  handedBack(s, 'bh2', T, 10);
  assert.strictEqual(TH.folderWorkers(E, T, { homeOnly: true }).map((x) => x.id).join(), 'bh2', 'homeOnly: only home workers');
}));

test('released live home workers through the real core: worktree remove and a forced merge refuse them, and let go once the worker is stopped', async () => {
  const mk = (spec, extra = {}) => orch.task.create({ spec, files_owned: [`hm${++n}/${spec}.js`], acceptance: { files_within_owned: true }, ...extra });
  const hw = async (id, extra = {}) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, worktree: `${dir}/data/workers/${id}/home`, ...extra });
  const work = async (id, tree) => { // the home worker takes the task by its lease and hands it back: no lease, a hand-back that names the worker
    const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    try { const a = await orch.task.assign({ task_id: tree.id, worker_id: id }); await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } }); } finally { await c.close(); }
  };
  // 1. worktree remove
  const t1 = await mk('rm1');
  await orch.task.worktreeCreate({ task_id: t1.id });
  await hw('hm-1');
  await work('hm-1', t1);
  assert.ok(!(await orch.task.get({ task_id: t1.id })).lease, 'released');
  await assert.rejects(orch.task.worktreeRemove({ task_id: t1.id }), (e) => e.code === 'E_WORKER_LIVE' && e.detail.worker_id === 'hm-1');
  await orch.worker.write({ id: 'hm-1', state: 'stopped', pid: deadPid(), exited_at: Date.now() });
  assert.ok((await orch.task.worktreeRemove({ task_id: t1.id })).worktree.removed_at > 0, 'a stopped worker holds nothing');
  // 2. a forced merge of a task not done: the home worker's turn is running in its tree
  const t2 = await mk('mg2');
  const p2 = (await orch.task.worktreeCreate({ task_id: t2.id })).worktree.path;
  write(p2, `hm${++n}/f.txt`, 'f\n'); commit(p2, 'f');
  await hw('hm-2');
  await work('hm-2', t2);
  const force = { task_ids: [t2.id], force: true, reason: 'the refusal under test', evaluate: false };
  await assert.rejects(orch.integration.merge(force), (e) => e.code === 'E_WORKER_LIVE' && e.detail.worker_id === 'hm-2', 'a running home worker is in the tree');
  await hw('hm-2', { state: 'idle' });
  const idle = await orch.integration.merge(force).then(() => null, (x) => x);
  assert.ok(!idle || idle.code !== 'E_WORKER_LIVE', `an idle one does not block a forced merge, as an idle folder worker does not: ${idle && idle.message}`);
});

test('a home worker that took a task in a tree and released it with no result is still in that tree while it runs; a review task names no tree', () => withStore((E, s) => {
  task(s, 'taken', { state: 'open' });
  task(s, 'rv', { acceptance: { verdict: true }, worktree: { path: OTHER, branch: 'z', repo: 'C:/proj/repo' } });
  worker(s, 'bh3', { worktree: 'C:/data/workers/bh3/home', state: 'idle', task_id: 'taken' });
  assert.strictEqual(TH.inTree(E, T).id, 'bh3', 'it handed nothing back, but the task its row names is worked in T');
  worker(s, 'bh4', { worktree: 'C:/data/workers/bh4/home', state: 'idle', task_id: 'rv' });
  assert.strictEqual(TH.inTree(E, OTHER), null, 'a review task is no work in the tree');
  task(s, 'taken-done', { state: 'released', worktree: { path: OTHER, branch: 'q', repo: 'C:/proj/repo' }, handoff: { by: 'bh3', at: 5000 } });
  worker(s, 'bh3', { worktree: 'C:/data/workers/bh3/home', state: 'idle', task_id: 'taken-done' });
  assert.strictEqual(TH.inTree(E, T), null, 'when its row task was handed back, the newest hand-back wins');
  assert.strictEqual(TH.inTree(E, OTHER).id, 'bh3');
}));

test('a home worker that handed back in one tree, then took a task in another and released it with no result, stands in the second tree only', () => withStore((E, s) => {
  worker(s, 'bh5', { worktree: 'C:/data/workers/bh5/home', state: 'idle', task_id: 'b-task' });
  handedBack(s, 'bh5', T, 1000);
  task(s, 'b-task', { state: 'open', worktree: { path: OTHER, branch: 'bb', repo: 'C:/proj/repo' } });
  assert.strictEqual(TH.inTree(E, OTHER).id, 'bh5', 'a second worker may not take the tree it last worked');
  assert.strictEqual(TH.inTree(E, T), null, 'and the older hand-back no longer holds the first');
  assert.strictEqual(W.liveWorkerIn(E, OTHER).id, 'bh5');
}));
