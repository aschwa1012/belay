'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-tree-author.test.cjs -- a reviewer whose hand-back recorded the reviewed tree changed (or unreadable) is an author of the work in that tree
// (review-cover.cjs treeAuthored): refused at task.assign and at the verdict check of any LATER review of the same repository and branch, while its own
// flagged hand-back is still judged. Real core, sandbox store, real git repositories for the end-to-end cases; plain rows for the predicate.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { treeAuthored } = require('../../src/core/review-cover.cjs');

const { openCore } = core('index.cjs');

let dir, orch;
const cores = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function repo(label) {
  const wt = path.join(dir, `repo-${label}`).split('\\').join('/');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'base');
  return wt;
}

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});
after(async () => {
  for (const c of cores.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function worker(id, wt) {
  if (!cores.has(id)) {
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt });
    cores.set(id, await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false }));
  }
  return cores.get(id);
}
async function doneWork(label, wt) {
  const t = await orch.task.create({ spec: `${label} work`, acceptance: PASS });
  const c = await worker(`coder-${label}`, wt);
  const a = await orch.task.assign({ task_id: t.id, worker_id: `coder-${label}` });
  await c.lease.release({ lease_id: a.new_lease.id, reason: 'done' });
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id, worktree: wt })).state, 'done');
  return t;
}
const verdictOf = (row) => row.results.checks.find((c) => c.kind === 'verdict');
const newReview = (work) => orch.task.create({ spec: `review ${work.id}`, depends_on: [work.id], acceptance: { verdict: true } });
const selfReview = (err) => err.code === 'E_SELF_REVIEW' && /left a.txt in the tree of/.test(err.message) && /different worker/.test(err.message);

test('end to end: R changes the tree while holding X; its own verdict is judged and flagged; a later review of X by R is refused at assign', async () => {
  const wt = repo('e2e');
  const w = await doneWork('e2e', wt);
  const r1 = await newReview(w);
  const rc = await worker('rev-e2e', wt);
  const a = await orch.task.assign({ task_id: r1.id, worker_id: 'rev-e2e' });
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\n');
  await rc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'judged' } });
  const row = await orch.task.evaluate({ task_id: r1.id, worktree: wt });
  assert.strictEqual(verdictOf(row).detail.tree_changed, true);
  assert.strictEqual(verdictOf(row).executable, true, 'its own hand-back is judged, not refused for its own flag');
  assert.strictEqual(row.state, 'done');
  const r2 = await newReview(w);
  await assert.rejects(orch.task.assign({ task_id: r2.id, worker_id: 'rev-e2e' }), selfReview);
  assert.deepStrictEqual(await orch.task.assign({ task_id: r2.id, worker_id: 'rev-e2e', check_only: true }).catch((e) => e.code), 'E_SELF_REVIEW', 'check_only refuses the same way');
  // another worker is not refused
  await worker('rev-other', wt);
  assert.strictEqual((await orch.task.assign({ task_id: r2.id, worker_id: 'rev-other' })).task.state, 'assigned');
});

test('the verdict check refuses a later hand-back of the same worker on the tree it wrote in, though the assign was granted before the write', async () => {
  const wt = repo('verdict');
  const w = await doneWork('verdict', wt);
  const r1 = await newReview(w); const r2 = await newReview(w);
  const rc = await worker('rev-verdict', wt);
  const a1 = await orch.task.assign({ task_id: r1.id, worker_id: 'rev-verdict' });
  const a2 = await orch.task.assign({ task_id: r2.id, worker_id: 'rev-verdict' }); // both leases are granted while the tree is still clean
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\n');
  await rc.lease.release({ lease_id: a1.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'one' } });
  assert.strictEqual(verdictOf(await orch.task.evaluate({ task_id: r1.id, worktree: wt })).executable, true);
  await rc.lease.release({ lease_id: a2.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'two' } });
  const c2 = verdictOf(await orch.task.evaluate({ task_id: r2.id, worktree: wt }));
  assert.strictEqual(c2.passed, false);
  assert.strictEqual(c2.executable, false, 'the second hand-back cannot stand as a judgement');
  assert.match(c2.detail.reason, /left a.txt in the tree of .* during review .*, and a worker cannot judge its own work/);
});

// The predicate over plain rows.
const wt = (b) => ({ repo: 'C:/r', branch: b });
const review = (id, by, tree, deps = ['X'], extra = {}) => ({ id, depends_on: deps, acceptance: { verdict: true }, handoff: { by, lease_id: `l-${id}`, ...(tree === undefined ? {} : { tree }), ...extra } });
const base = () => [{ id: 'X', worktree: wt('b1') }, { id: 'F', repairs: 'X', worktree: wt('b1') }, { id: 'Y', worktree: wt('b2') }, { id: 'S', worktree: wt('b1') }, { id: 'N' }];

test('treeAuthored: changed true or unreadable on a known tree counts; unchanged, a different worker, no tree and an unknown tree do not', () => {
  const t = (changed, worktree = 'C:/r/wt') => ({ worktree, changed });
  const hit = (tree, ids, by = 'R') => treeAuthored([...base(), review('R1', 'R', tree)], by, ids);
  assert.strictEqual(hit(t(true), ['X']).tree, 'changed');
  assert.deepStrictEqual(hit(t(true), ['X']), { task_id: 'R1', id: 'l-R1', reviewed_task_id: 'X', tree: 'changed' });
  assert.strictEqual(hit(t(null), ['X']).tree, 'unread', 'a snapshot that could not be read whole is not ruled out');
  assert.strictEqual(treeAuthored([{ id: 'N' }, review('R9', 'R', t(null), ['N'])], 'R', ['N']), null, 'unreadable on work with no belay branch: nothing can reach a merge');
  assert.strictEqual(treeAuthored([{ id: 'N' }, review('R9', 'R', t(true), ['N'])], 'R', ['N']).tree, 'changed', 'a change is a change whether or not the task has a branch');
  assert.strictEqual(hit(t(false), ['X']), null, 'unchanged: still reviews');
  assert.strictEqual(hit(t(true), ['X'], 'someone-else'), null);
  assert.strictEqual(hit(undefined, ['X']), null, 'no tree on the hand-back');
  assert.strictEqual(hit({ changed: null, error: 'no grant snapshot was attached' }, ['X']).tree, 'unread', 'no worktree on the hand-back, but the task has a branch: the key is available');
  assert.strictEqual(hit({ changed: null, error: 'no hand-back snapshot' }, ['X']).tree, 'unread');
});

test('treeAuthored: keyed by the branch, not the unit: a fix, a sharer and a follow-up on it are covered; another branch and a task without a tree are not', () => {
  const rows = [...base(), { id: 'FU', follows_up: { task_id: 'X' }, worktree: wt('b1') }, review('R1', 'R', { worktree: 'C:/r/wt', changed: true })];
  const by = (ids) => treeAuthored(rows, 'R', ids);
  for (const id of ['X', 'F', 'S', 'FU']) assert.ok(by([id]), `${id} shares X's branch`);
  assert.strictEqual(by(['Y']), null, 'another branch');
  assert.strictEqual(by(['N']), null, 'a task with no tree of its own is not keyed (its review by id still is)');
  // the other way round: R wrote while reviewing the follow-up FU; the work X is outside FU's reach by the unit's own rule, but it is on FU's branch
  const viaFu = [...base(), { id: 'FU', follows_up: { task_id: 'X' }, worktree: wt('b1') }, review('R3', 'R', { worktree: 'C:/r/wt', changed: true }, ['FU'])];
  assert.ok(treeAuthored(viaFu, 'R', ['X']), 'X is on the branch R wrote in while reviewing FU');
  assert.strictEqual(treeAuthored(viaFu, 'R', ['Y']), null);
  const noTree = [{ id: 'N' }, review('R2', 'R', { worktree: 'C:/x', changed: true }, ['N'])];
  assert.ok(treeAuthored(noTree, 'R', ['N']), 'the reviewed task itself is covered even when it has no branch key');
});

test('treeAuthored: the review being judged is excepted; an older hand-back of a review row still counts as evidence', () => {
  const rows = [...base(), review('R1', 'R', { worktree: 'C:/r/wt', changed: true })];
  assert.strictEqual(treeAuthored(rows, 'R', ['X'], undefined, [], 'R1'), null, 'its own hand-back');
  assert.ok(treeAuthored(rows, 'R', ['X'], undefined, [], 'R9'), 'another review\'s');
  // the review row was overwritten by another reviewer's hand-back: only the history still says R wrote
  const overwritten = [...base(), review('R1', 'other', { worktree: 'C:/r/wt', changed: false })];
  assert.strictEqual(treeAuthored(overwritten, 'R', ['X']), null);
  const old = review('R1', 'R', { worktree: 'C:/r/wt', changed: true });
  assert.ok(treeAuthored(overwritten, 'R', ['X'], undefined, [old]), 'the older version is read');
});
