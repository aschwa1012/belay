'use strict';
// task-id.test.cjs — a task belay makes from another is named after the work: <work>-fix-N, <work>-conflict-N, <work>-followup-N,
// <work>-review. Real core over a sandbox store (and a throwaway repository for the branch and folder), never this checkout.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');
const { isPathId } = core('path-id.cjs');
const TID = core('task-id.cjs');

const { openCore } = core('index.cjs');
const ACC = { files_within_owned: true };
let dir, repo, orch;
before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

let nf = 0;
const fix = (of, over = {}) => orch.task.create({ spec: `fix ${of}`, acceptance: ACC, repairs: of, files_owned: [`own/${++nf}`], ...over });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('fixes are numbered from the root work, a fix of a fix included', async () => {
  await orch.task.create({ id: 'w', spec: 'work', acceptance: ACC });
  assert.strictEqual((await fix('w')).id, 'w-fix-1');
  assert.strictEqual((await fix('w')).id, 'w-fix-2');
  assert.strictEqual((await fix('w-fix-1')).id, 'w-fix-3', 'a fix of a fix names the work it began from, not a longer chain');
});

test('a review is <work>-review, then -review-2 once the first is gone; a review of a fix is <fix>-review', async () => {
  await orch.task.create({ id: 'rv', spec: 'work', acceptance: ACC });
  const r1 = await orch.task.create({ spec: 'review rv', acceptance: { verdict: true }, depends_on: ['rv'] });
  assert.strictEqual(r1.id, 'rv-review');
  await orch.task.cancel({ task_id: r1.id });
  const r2 = await orch.task.create({ spec: 'review rv again', acceptance: { verdict: true }, depends_on: ['rv'] });
  assert.strictEqual(r2.id, 'rv-review-2');
  const f = await fix('rv');
  const rf = await orch.task.create({ spec: 'review the fix', acceptance: { verdict: true }, depends_on: [f.id] });
  assert.strictEqual(rf.id, 'rv-fix-1-review');
});

test('a work whose id is a UUID keeps its whole id in front, and the result is still a path id', async () => {
  const w = await orch.task.create({ spec: 'generated id', acceptance: ACC });
  assert.match(w.id, UUID_RE, 'a task made by hand with no relation keeps a generated id');
  const f = await fix(w.id);
  assert.strictEqual(f.id, `${w.id}-fix-1`);
  assert.ok(isPathId(f.id) && f.id.length === 42);
});

test('an id at the length limit is cut, carries a digest of the whole work id, and two works sharing a start stay apart', async () => {
  const a = `${'a'.repeat(63)}1`, b = `${'a'.repeat(63)}2`;
  assert.strictEqual(a.length, 64);
  await orch.task.create({ id: a, spec: 'long a', acceptance: ACC });
  await orch.task.create({ id: b, spec: 'long b', acceptance: ACC });
  const fa = (await fix(a)).id, fb = (await fix(b)).id, fa2 = (await fix(a)).id;
  for (const id of [fa, fb, fa2]) assert.ok(isPathId(id) && id.length <= 64, `${id} (${id.length})`);
  assert.ok(fa.endsWith('-fix-1') && fa2.endsWith('-fix-2') && fb.endsWith('-fix-1'));
  assert.notStrictEqual(fa, fb, 'the digest tells them apart');
  assert.strictEqual(fa2.slice(0, -1), fa.slice(0, -1), 'the same work cuts the same way');
});

test('a taken id is skipped, without regard to case', async () => {
  await orch.task.create({ id: 'cw', spec: 'work', acceptance: ACC });
  await orch.task.create({ id: 'CW-Fix-1', spec: 'by hand', acceptance: ACC });
  assert.strictEqual((await fix('cw')).id, 'cw-fix-2', 'CW-Fix-1 would name the same folder on this file system');
});

test('two items of one batch that repair the same work do not choose one name', async () => {
  await orch.task.create({ id: 'bw', spec: 'work', acceptance: ACC });
  const out = await orch.task.create({ tasks: [
    { spec: 'fix one', acceptance: ACC, repairs: 'bw', files_owned: ['p'] },
    { spec: 'fix two', acceptance: ACC, repairs: 'bw', files_owned: ['q'] },
  ] });
  assert.deepStrictEqual(out.tasks.map((t) => t.id), ['bw-fix-1', 'bw-fix-2']);
});

test('a conflict fix and a follow-up are named by their kind', async () => {
  await orch.task.create({ id: 'kw', spec: 'work', acceptance: ACC });
  const stamp = core('policy-stamp.cjs');
  const real = stamp.openClaim;
  stamp.openClaim = () => ({ step: 'fix_conflict' });
  try { assert.strictEqual((await fix('kw')).id, 'kw-conflict-1'); } finally { stamp.openClaim = real; }
  assert.strictEqual((await fix('kw')).id, 'kw-fix-1', 'a conflict fix is counted apart from the fixes');
  const E = { store: null };
  assert.strictEqual(typeof TID.derive, 'function');
  void E;
});

test('a follow-up is <root>-followup-N, numbered past the ones that exist', () => {
  const taken = new Set();
  const store = { p: () => ({ get: () => undefined }) };
  const E = { store };
  const own = { follows_up: { root: 'fw', review_id: 'r', task_id: 'fw' } };
  assert.strictEqual(TID.derive(E, callerFor('orchestrator'), { spec: 's' }, own, taken), 'fw-followup-1');
  assert.strictEqual(TID.derive(E, callerFor('orchestrator'), { spec: 's' }, own, taken), 'fw-followup-2');
});

test('the branch and the folder of a task with a tree follow its derived id', async () => {
  await orch.task.create({ id: 'tw', spec: 'work', acceptance: ACC, files_owned: ['t.txt'], worktree: true });
  const f = await orch.task.create({ spec: 'fix tw', acceptance: ACC, repairs: 'tw', files_owned: ['u.txt'], worktree: true });
  assert.strictEqual(f.id, 'tw-fix-1');
  assert.strictEqual(f.worktree.branch, 'belay/tw-fix-1');
  assert.strictEqual(path.basename(f.worktree.path), 'tw-fix-1');
});

test('a branch a previous store left is skipped, as a taken id is', async () => {
  await orch.task.create({ id: 'sk', spec: 'work', acceptance: ACC, files_owned: ['sk.txt'], worktree: true });
  require('./worktree-helpers.cjs').git(repo, 'branch', 'belay/sk-fix-1');
  const f = await orch.task.create({ spec: 'fix sk', acceptance: ACC, repairs: 'sk', files_owned: ['sk2.txt'], worktree: true });
  assert.strictEqual(f.id, 'sk-fix-2', 'belay/sk-fix-1 exists in the repository, so the tree would have been refused');
  assert.strictEqual(f.worktree.branch, 'belay/sk-fix-2');
});

test('two simultaneous creates of fixes for one work, each with a tree, choose different ids', async () => {
  await orch.task.create({ id: 'cc', spec: 'work', acceptance: ACC, files_owned: ['cc.txt'], worktree: true });
  const [a, b] = await Promise.all([
    orch.task.create({ spec: 'fix cc one', acceptance: ACC, repairs: 'cc', files_owned: ['cc1.txt'], worktree: true }),
    orch.task.create({ spec: 'fix cc two', acceptance: ACC, repairs: 'cc', files_owned: ['cc2.txt'], worktree: true }),
  ]);
  assert.deepStrictEqual([a.id, b.id].sort(), ['cc-fix-1', 'cc-fix-2'], 'the second call skipped the id the first held while its tree was made');
  const again = await fix('cc');
  assert.strictEqual(again.id, 'cc-fix-3', 'both are written and nothing stays held');
});

test('an item refused after another chose its id releases it', async () => {
  await orch.task.create({ id: 'rl', spec: 'work', acceptance: ACC });
  await assert.rejects(orch.task.create({ tasks: [
    { spec: 'fix rl', acceptance: ACC, repairs: 'rl', files_owned: ['rl1'] },
    { spec: 'bad', acceptance: ACC, id: 'x', worktree: 5 },
  ] }), (e) => e.code === 'E_ARGS');
  assert.strictEqual((await fix('rl')).id, 'rl-fix-1', 'the refused call held nothing');
});

test('a leftover branch that differs only in case is skipped too', async () => {
  await orch.task.create({ id: 'vb', spec: 'work', acceptance: ACC, files_owned: ['vb.txt'], worktree: true });
  require('./worktree-helpers.cjs').git(repo, 'branch', 'belay/VB-fix-1');
  const f = await orch.task.create({ spec: 'fix vb', acceptance: ACC, repairs: 'vb', files_owned: ['vb2.txt'], worktree: true });
  assert.strictEqual(f.id, 'vb-fix-2', 'belay/VB-fix-1 would compare equal to belay/vb-fix-1 on some hosts');
});

test('a fix and another fix-or-follow-up created at once for one root take different numbers', async () => {
  await orch.task.create({ id: 'mx', spec: 'work', acceptance: ACC, files_owned: ['mx.txt'], worktree: true });
  const made = await Promise.all([1, 2, 3].map((n) => orch.task.create({ spec: 'fix mx ' + n, acceptance: ACC, repairs: 'mx', files_owned: ['mx' + n + '.txt'], worktree: true })));
  assert.deepStrictEqual(made.map((m) => m.id).sort(), ['mx-fix-1', 'mx-fix-2', 'mx-fix-3']);
});
