'use strict';
// tree-lease-table.test.cjs — proposed ADR 0089 piece 2 as a case table. For a task that has a tree T, every combination of
// who holds what in T (nobody, the taker itself, another worker; a work lease, a review lease, a released lease, an expired
// one; another worker whose FOLDER is T), the taker's folder (T, another tree, a neutral home) and substrate, and whether T is
// the task's own tree or inherited with tree_of, with the answer BEFORE (ADR 0058 amendment 1: the folder rule) and AFTER
// (a Claude Code worker takes the tree by its work lease; Codex keeps the folder rule). Every repository is a throwaway one.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');
const { teardown } = require('../helpers/teardown.cjs');
const { deadPid } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
let dir, repo, orch, op, home, doneTask, otherTree;

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  home = `${dir}/home`;
  require('node:fs').mkdirSync(home, { recursive: true });
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  // a done task the review tasks depend on, and another tree for "folder = another tree"
  doneTask = await orch.task.create({ spec: 'done work', files_owned: ['done.js'], acceptance: { files_within_owned: true } });
  const dp = (await orch.task.worktreeCreate({ task_id: doneTask.id })).worktree.path;
  assert.strictEqual((await orch.task.evaluate({ task_id: doneTask.id, worktree: dp })).state, 'done');
  const o = await orch.task.create({ spec: 'the other tree', files_owned: ['other.js'], acceptance: { files_within_owned: true } });
  otherTree = (await orch.task.worktreeCreate({ task_id: o.id })).worktree.path;
});

after(async () => {
  await teardown(null, [() => op && op.close(), () => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]);
});

// ---- the table ----
const HOLDERS = [
  { who: 'none', lease: null },
  ...['work', 'review', 'released', 'expired'].flatMap((lease) => [{ who: 'same', lease }, { who: 'other', lease }]),
  { who: 'other', lease: 'folder' }, // another worker whose folder is the tree, holding no lease
];
const FOLDERS = ['tree', 'other_tree', 'neutral'];
const SUBSTRATES = ['claude-code', 'codex'];
const TREES = ['own', 'tree_of'];

// BEFORE: ADR 0058 amendment 1, for everyone: allowed only when the worker's folder is the task's tree.
const before_ = (c) => (c.folder === 'tree' ? 'allowed' : 'refused: folder');
// AFTER: Codex unchanged. Claude Code: refused when its folder is another tree; refused when another worker holds a work lease on
// the tree (live or expired, not released, never a review); refused when another worker's folder is the tree and its own is not;
// otherwise allowed (a neutral home may take any tree; one worker may take two trees in turn).
function after_(c) {
  if (c.substrate === 'codex') return before_(c);
  if (c.folder === 'other_tree') return 'refused: folder';
  if (c.who === 'other' && (c.lease === 'work' || c.lease === 'expired')) return 'refused: lease';
  if (c.who === 'other' && c.lease === 'folder' && c.folder !== 'tree') return 'refused: occupied';
  return 'allowed';
}

const CASES = [];
for (const h of HOLDERS) for (const folder of FOLDERS) for (const substrate of SUBSTRATES) for (const tree of TREES) CASES.push({ ...h, folder, substrate, tree });
const label = (c) => `${c.who}${c.lease ? `/${c.lease}` : ''} | folder ${c.folder} | ${c.substrate} | ${c.tree}`;

test('the table has every combination (120 cases) and Codex answers as before in all of them', () => {
  assert.strictEqual(CASES.length, 10 * 3 * 2 * 2);
  for (const c of CASES.filter((x) => x.substrate === 'codex')) assert.strictEqual(after_(c), before_(c), label(c));
  const changed = CASES.filter((c) => after_(c) !== before_(c));
  assert.ok(changed.length > 0 && changed.every((c) => c.substrate === 'claude-code'), 'only Claude Code answers change');
});

// One tree per holder situation, shared by the cases that differ only in the taker (its folder, substrate, own tree or tree_of): that is ~30 trees, not 120.
// A taker's grant is released after its case and its worker row is stopped, so no case sees an earlier one. Only a "same worker" holder is the taker itself, so
// its group is also keyed by the taker's folder and substrate.
let k = 0;
const groups = new Map();
const w = (id, worktree, substrate = 'claude-code', extra = {}) => orch.worker.write({ id, substrate, pid: process.pid, state: 'running', session_id: `s-${id}`, worktree, ...extra });
function group(c) {
  const key = `${c.who}/${c.lease}${c.who === 'same' ? `/${c.folder}/${c.substrate}` : ''}`;
  if (!groups.has(key)) groups.set(key, makeGroup(c, ++k));
  return groups.get(key);
}
async function makeGroup(c, i) {
  const ids = {};
  const mk = (spec, extra = {}) => orch.task.create({ spec, files_owned: [`t${i}/${spec.replace(/\W/g, '')}.js`], acceptance: { files_within_owned: true }, ...extra });
  const base = await mk(`base${i}`);
  const T = (await orch.task.worktreeCreate({ task_id: base.id })).worktree.path;
  const viaTreeOf = await mk(`taker${i}`, { tree_of: base.id });
  if (c.who !== 'none') {
    ids.holder = c.who === 'same' ? `tk-same-${i}` : `ho${i}`;
    if (c.who === 'other') await w(ids.holder, c.lease === 'folder' ? T : home);
    if (c.lease && c.lease !== 'folder') {
      const held = c.lease === 'review'
        ? await orch.task.create({ spec: `review${i}`, depends_on: [doneTask.id], tree_of: base.id, acceptance: { verdict: true } })
        : await mk(`held${i}`, { tree_of: base.id });
      // the holder's lease is granted by the real assign: a holder in a neutral home is a Claude Code worker, so it takes the tree by its lease
      if (c.who === 'same') await w(ids.holder, home);
      const a = await orch.task.assign({ task_id: held.id, worker_id: ids.holder, ...(c.lease === 'expired' ? { ttl_ms: 1 } : {}) });
      if (c.lease === 'released') await op.lease.release({ lease_id: a.new_lease.id, reason: 'table' });
      if (c.lease === 'expired') for (let n = 0; n < 200 && !(await orch.task.get({ task_id: held.id })).lease.expired; n++) await new Promise((r) => setTimeout(r, 5));
      ids.heldTask = held.id; ids.lease = a.new_lease.id;
    }
  }
  return { base, viaTreeOf, T, ids };
}
async function setup(c) {
  const g = await group(c);
  const taker = c.tree === 'own' ? g.base : g.viaTreeOf;
  const folderOf = { tree: g.T, other_tree: otherTree, neutral: home }[c.folder];
  const takerId = c.who === 'same' ? g.ids.holder : `tk${++k}`;
  await w(takerId, folderOf, c.substrate); // the taker's own row last, in the folder this case asks about
  return { taker, T: g.T, ids: { ...g.ids, taker: takerId } };
}
const finish = async (c, ids) => { if (c.who !== 'same') await w(ids.taker, home, c.substrate, { state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event' }); };

for (const c of CASES) {
  test(`assign: ${label(c)} -> ${after_(c)} (before: ${before_(c)})`, async () => {
    const { taker, T, ids } = await setup(c);
    try {
      const want = after_(c);
      if (want === 'allowed') {
        const r = await orch.task.assign({ task_id: taker.id, worker_id: ids.taker });
        assert.strictEqual(r.new_lease.holder, ids.taker);
        await op.lease.release({ lease_id: r.new_lease.id, reason: 'table' });
        return;
      }
      let e = null;
      await orch.task.assign({ task_id: taker.id, worker_id: ids.taker }).catch((x) => { e = x; });
      assert.ok(e, `${label(c)} was granted`);
      assert.strictEqual(e.code, 'E_PRECONDITION');
      if (want === 'refused: lease') {
        assert.match(e.message, new RegExp(ids.holder)); // names the holder, the tree and the remedy
        assert.ok(e.message.includes(T) && /wait until .* releases it/.test(e.message), e.message);
        assert.strictEqual(e.detail.holder, ids.holder);
        assert.strictEqual(e.detail.tree, T);
        assert.strictEqual(e.detail.lease_id, ids.lease);
      } else if (want === 'refused: occupied') {
        assert.match(e.message, new RegExp(`worker ${ids.holder}'s folder`));
        assert.strictEqual(e.detail.tree_occupied, true);
      } else {
        assert.match(e.message, /has its own worktree/); // the folder refusal, as before
      }
      // a refusal writes nothing: the task has no lease from this call
      const v = await orch.task.get({ task_id: taker.id });
      assert.ok(!v.lease || v.lease.holder !== ids.taker);
    } finally { await finish(c, ids); }
  });
}

test('one Claude Code worker takes two trees in turn', async () => {
  const mk = (s) => orch.task.create({ spec: s, files_owned: [`two/${s}.js`], acceptance: { files_within_owned: true } });
  const a = await mk('twoa'), b = await mk('twob');
  await orch.task.worktreeCreate({ task_id: a.id });
  await orch.task.worktreeCreate({ task_id: b.id });
  await orch.worker.write({ id: 'w-two', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-w-two', worktree: home });
  const l1 = await orch.task.assign({ task_id: a.id, worker_id: 'w-two' });
  await op.lease.release({ lease_id: l1.new_lease.id, reason: 'table' });
  assert.strictEqual((await orch.task.assign({ task_id: b.id, worker_id: 'w-two' })).new_lease.holder, 'w-two');
});

test('check_only: a spawn that names claude-code and a neutral home takes the lease rule; one that names no substrate keeps the folder rule', async () => {
  const b = await orch.task.create({ spec: 'co base', files_owned: ['co/b.js'], acceptance: { files_within_owned: true } });
  const T = (await orch.task.worktreeCreate({ task_id: b.id })).worktree.path;
  const f = await orch.task.create({ spec: 'co held', tree_of: b.id, files_owned: ['co/held.js'], acceptance: { files_within_owned: true } });
  const x = await orch.task.create({ spec: 'co ask', tree_of: b.id, files_owned: ['co/ask.js'], acceptance: { files_within_owned: true } });
  const ok = await orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', worktree: home, substrate: 'claude-code' });
  assert.strictEqual(ok.assignable, true);
  await assert.rejects(orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', worktree: home }), (e) => e.code === 'E_PRECONDITION' && /has its own worktree/.test(e.message));
  await assert.rejects(orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', worktree: home, substrate: 'codex' }), (e) => e.code === 'E_PRECONDITION');
  assert.strictEqual((await orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', worktree: T })).assignable, true);
  await orch.worker.write({ id: 'w-co', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-co', worktree: home });
  await orch.task.assign({ task_id: f.id, worker_id: 'w-co' });
  const e = await assert.rejects(orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', worktree: home, substrate: 'claude-code' }), (err) => err.code === 'E_PRECONDITION' && err.detail.holder === 'w-co' && err.detail.tree === T);
  assert.strictEqual(e, undefined);
  await assert.rejects(orch.task.assign({ task_id: x.id, check_only: true, worker_id: 'spawn-1', substrate: 'gemini' }), (err) => err.code === 'E_ARGS');
});
