'use strict';
require('../helpers/tmp.cjs');
// An older hand fix H of work X that nobody reviewed, then a second review refutes X, the plan's fix F1 is re-reviewed and held. F1's review judged F1's branch: it covers H
// only when H's commits are in that branch. H in a tree of its own reads unreviewed (the work stays pending, E1 names H); H worked in the work's tree (tree_of) is covered.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, makeRepo } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const RUN = 'test-run';
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);

async function judge(e, review, result, who) {
  const w = await e.worker(who);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}

async function scene(label, ownTree) {
  const e = await env(label);
  try { return await build(e, ownTree); } catch (err) { await e.close(); throw err; }
}
async function build(e, ownTree) {
  const repo = makeRepo(e.dir); await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo }); const { work: X } = await workDone(e, PLAN, { repo });
  await e.worker('rv'); await e.worker('rv2');
  const x = e.exec();
  const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
  await judge(e, R1, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv');
  const H = await e.orch.task.create({ spec: 'hand fix: write h.txt', repairs: X.id, acceptance: PASS, ...(ownTree ? {} : { tree_of: X.id }) });
  const hWt = ownTree ? (await e.op.task.worktreeCreate({ task_id: H.id, repo })).worktree : (await e.h.task.get({ task_id: H.id })).worktree || ((await e.h.task.get({ task_id: H.id })).task || {}).worktree;
  write(hWt.path, 'h.txt', 'h\n'); commit(hWt.path, 'hand fix');
  const hb = await e.worker('builder-h', hWt.path);
  const ha = await e.orch.task.assign({ task_id: H.id, worker_id: 'builder-h' });
  await hb.lease.release({ lease_id: ha.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: H.id, trigger: 'release' })).state, 'done');
  const R2 = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } });
  await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv2' });
  await judge(e, R2.id, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv2');
  await x.tick();
  const F1 = (await snap(e)).tasks.find((t) => t.repairs === X.id && t.id !== H.id);
  assert.ok(F1, 'the plan made a fix');
  write(F1.worktree.path, 'fix2.txt', 'f\n'); commit(F1.worktree.path, 'fix');
  await (await e.worker(F1.lease.holder)).lease.release({ lease_id: F1.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: F1.id, trigger: 'release' })).state, 'done');
  await x.tick();
  const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F1.id));
  await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
  return { e, x, X, H, F1 };
}

test('a hand fix in a tree of its own is not covered by the review of a later fix in the work\'s tree', async () => {
  const { e, x, X, H } = await scene('own-tree-a', true);
  try {
    const s = await snap(e);
    const rv = s.tasks.find((t) => t.id === X.id).review;
    assert.strictEqual(rv.state, 'pending', 'F1\'s review judged F1\'s branch, which does not hold H\'s commits');
    assert.strictEqual(rv.unreviewed_fix, H.id);
    assert.strictEqual(s.tasks.find((t) => t.id === H.id).review.unreviewed_fix, H.id, 'the fix reads the same');
    const told = PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 're_review');
    assert.strictEqual(told.length, 1, 'the orchestrator is told: E1 re_review naming H');
    assert.strictEqual(told[0].trigger.id, H.id);
    assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'the plan merges nothing while H has no review');
  } finally { await e.close(); }
});

test('a hand fix worked in the work\'s own tree (tree_of) is covered by the review of a later fix there: the default flow is unchanged', async () => {
  const { e, x, X, H, F1 } = await scene('own-tree-b', false);
  try {
    const s = await snap(e);
    const rv = s.tasks.find((t) => t.id === X.id).review;
    assert.strictEqual(rv.state, 'holds');
    assert.strictEqual(rv.unreviewed_fix, undefined);
    assert.deepStrictEqual(PW.derive(s).filter((w) => w.field === 're_review'), []);
    assert.strictEqual(s.tasks.find((t) => t.id === H.id).worktree.branch, s.tasks.find((t) => t.id === F1.id).worktree.branch, 'the same branch, so the review judged H\'s commits too');
    assert.ok(names(await x.tick()).includes('integrate:done'));
  } finally { await e.close(); }
});

test('trees compared on rows: another branch is not covered; a member with no belay tree to compare is covered as before', () => {
  const RS = require('../../src/core/review-state.cjs');
  const W = { id: 'W', state: 'done', run_id: 'r', depends_on: [] };
  const R1 = { id: 'R1', state: 'done', acceptance: { verdict: true }, depends_on: ['W'], run_id: 'r', results: { evaluated_at: 10, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  const tree = (branch) => ({ repo: 'C:/repo', branch });
  const ofHand = (hTree, f2Tree, hDone) => {
    const H = { id: 'H', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', worktree: hTree, ...(hDone != null ? { results: { evaluated_at: hDone } } : {}) };
    const F2 = { id: 'F2', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', answers: ['R0'], worktree: f2Tree };
    const R2 = { id: 'R2', state: 'done', acceptance: { verdict: true }, depends_on: ['F2'], run_id: 'r', results: { evaluated_at: 40, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
    const ix = { byId: new Map([W, R1, H, F2, R2].map((x) => [x.id, x])), born: new Map([['W', { s: 0, at: 0 }], ['R1', { s: 1, at: 5 }], ['H', { s: 2, at: 20 }], ['F2', { s: 3, at: 30 }], ['R2', { s: 4, at: 35 }]]), rootOf: (x) => x.repairs || x.id, reviewsOf: new Map([['W', [R1]], ['F2', [R2]]]), fixesOf: new Map([['W', [H, F2]]]), caps: new Map(), notice: new Map() };
    return RS.ofTask(W, ix).unreviewed_fix;
  };
  assert.strictEqual(ofHand(tree('belay/h'), tree('belay/w')), 'H', 'another branch');
  assert.strictEqual(ofHand(tree('belay/w'), tree('belay/w')), undefined, 'the same branch');
  assert.strictEqual(ofHand(undefined, tree('belay/w')), undefined, 'no tree to compare: covered, as before');
  assert.strictEqual(ofHand(tree('belay/h'), undefined), 'H', 'a reviewed member with no tree cannot vouch for a hand fix on a branch of its own (it was wrongly covered before: that merged an unreviewed branch)');
  // Order: the covering review R2 was created at 35. A hand fix done at 25 was in the tree it was given; one done at 38 was not, whatever the branch.
  assert.strictEqual(ofHand(tree('belay/w'), tree('belay/w'), 25), undefined, 'done before the review was created');
  assert.strictEqual(ofHand(tree('belay/w'), tree('belay/w'), 38), 'H', 'done after the review was created: the review never saw it');
});

// A hand fix H made (tree_of the work) but only worked and done AFTER the plan's fix F1 was re-reviewed and held: F1's review was created before H's commit existed.
test('a hand fix in the work\'s own tree that is done after a later fix\'s review was created is not covered by it', async () => {
  const e = await env('own-tree-order');
  try {
    const repo = makeRepo(e.dir); await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const { work: X } = await workDone(e, PLAN, { repo });
    await e.worker('rv'); await e.worker('rv2');
    const x = e.exec();
    const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
    await judge(e, R1, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv');
    const H = await e.orch.task.create({ spec: 'hand fix: write h.txt', repairs: X.id, tree_of: X.id, acceptance: PASS }); // made now, left open
    const R2 = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv2' });
    await judge(e, R2.id, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv2');
    await x.tick();
    const F1 = (await snap(e)).tasks.find((t) => t.repairs === X.id && t.id !== H.id);
    write(F1.worktree.path, 'fix2.txt', 'f\n'); commit(F1.worktree.path, 'fix');
    await (await e.worker(F1.lease.holder)).lease.release({ lease_id: F1.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F1.id, trigger: 'release' })).state, 'done');
    await x.tick();
    const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F1.id));
    await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
    // Only now is H worked, committed in the work's tree and done.
    const ha = await e.orch.task.assign({ task_id: H.id, worker_id: 'builder-1' });
    const hWt = (await e.h.task.get({ task_id: H.id })).worktree || ((await e.h.task.get({ task_id: H.id })).task || {}).worktree;
    write(hWt.path, 'h.txt', 'h\n'); commit(hWt.path, 'hand fix');
    await (await e.worker('builder-1')).lease.release({ lease_id: ha.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: H.id, trigger: 'release' })).state, 'done');
    const s = await snap(e);
    assert.strictEqual(s.tasks.find((t) => t.id === H.id).worktree.branch, s.tasks.find((t) => t.id === F1.id).worktree.branch, 'one branch');
    const rv = s.tasks.find((t) => t.id === X.id).review;
    assert.strictEqual(rv.state, 'pending', 'R4 was created before H\'s commit existed');
    assert.strictEqual(rv.unreviewed_fix, H.id);
    assert.strictEqual(PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 're_review').length, 1);
    assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'nothing merges H unreviewed');
  } finally { await e.close(); }
});

// The FIRST merge: an unreviewed hand fix in a tree of its own, done before the work's review refutes it; the plan's fix is then re-reviewed and held.
test('the first merge does not carry an unreviewed hand fix in a tree of its own', async () => {
  const e = await env('own-tree-first');
  try {
    const repo = makeRepo(e.dir); const { work: X } = await workDone(e, PLAN, { repo });
    await e.worker('rv');
    const x = e.exec();
    const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
    const H = await e.orch.task.create({ spec: 'hand fix: write h.txt', repairs: X.id, acceptance: PASS });
    const hWt = (await e.op.task.worktreeCreate({ task_id: H.id, repo })).worktree;
    write(hWt.path, 'h.txt', 'h\n'); commit(hWt.path, 'hand fix');
    const hb = await e.worker('builder-h', hWt.path);
    const ha = await e.orch.task.assign({ task_id: H.id, worker_id: 'builder-h' });
    await hb.lease.release({ lease_id: ha.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: H.id, trigger: 'release' })).state, 'done');
    await x.tick();
    await judge(e, R1, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv');
    await x.tick();
    const F1 = (await snap(e)).tasks.find((t) => t.repairs === X.id && t.id !== H.id);
    assert.ok(F1, 'the plan made a fix');
    write(F1.worktree.path, 'fix2.txt', 'f\n'); commit(F1.worktree.path, 'fix');
    await (await e.worker(F1.lease.holder)).lease.release({ lease_id: F1.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F1.id, trigger: 'release' })).state, 'done');
    await x.tick();
    const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F1.id));
    await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
    const rv = (await snap(e)).tasks.find((t) => t.id === X.id).review;
    assert.strictEqual(rv.state, 'pending'); assert.strictEqual(rv.unreviewed_fix, H.id);
    assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'the first merge carries nothing a review did not judge');
    const after = (await snap(e)).tasks;
    assert.notStrictEqual((after.find((t) => t.id === H.id).integration || {}).state, 'merged', 'H is not on the branch');
  } finally { await e.close(); }
});
