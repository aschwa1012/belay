'use strict';
require('../helpers/tmp.cjs');
// reviewer-that-wrote-is-author.test.cjs -- a reviewer whose hand-back recorded the reviewed tree changed (or unreadable) is an author of the work on that
// branch: refused every later review of it, at assign (the plan's re_review and raiser re-check end in the self-review exception and the orchestrator is woken)
// and at the verdict check. Real core, real git, real plan executor (policy-matrix-env.cjs); no process runs. The three paths are the ones a reviewer
// reached the merged head by: an uncommitted edit swept into the fix's commit, its own commit under a fix, and its own commit carried by a same-tree follow-up.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const HC = require('../../src/run/handback-commit.cjs');
const { deadPid } = require('../core/helpers.cjs');
const RT = require('../../src/core/review-tree.cjs');
const { decide } = require('../../src/core/review-left.cjs');

const test = guarded(nodeTest);
const BRANCH = `belay/integrate/${M.RUN}`;
const REFUTE = { verdict: 'refuted', summary: 'a.txt wrong', findings: [{ severity: 'blocking', clause: 'a', note: 'wrong' }] };
const HOLD = { verdict: 'holds', summary: 'fine', findings: [] };
const verdictOf = (row) => (row.results.checks || []).find((c) => c.kind === 'verdict');
const reviewsOn = async (e, id) => (await M.rowsOf(e)).filter((r) => r.acceptance && r.acceptance.verdict === true && (r.depends_on || []).includes(id));
const evalIn = (e, id, tree) => e.h.task.evaluate({ task_id: id, worktree: tree, trigger: 'release' });
const stepErr = (e, step) => (M.stepsOf(e).find((s) => s.step === step && s.outcome === 'exception') || {}).error;
const files = (repo) => git(repo, 'ls-tree', '-r', '--name-only', BRANCH).split('\n');

// X built by B in its own tree; the plan gives its review to R, which writes in the tree (`act`) and hands back `result`. -> the facts.
async function scene(e, { plan, act, result = REFUTE, builder = 'B' }) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 2 });
  await e.worker('R'); await e.worker('rv2');
  const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: plan });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, builder, t, undefined, wt)).state, 'done');
  await e.tick();
  const [rx] = await reviewsOn(e, t.id);
  assert.strictEqual(M.leaseOf(e, rx.id).holder, 'R', 'the plan gave the review to R');
  if (act) await act(wt);
  await (await e.worker('R')).lease.release({ lease_id: M.leaseOf(e, rx.id).id, reason: 'done', result });
  const first = await evalIn(e, rx.id, e.dir);
  return { repo, t, wt, rx, first };
}

// The refusal the plan ends with, as the orchestrator sees it: the step's exception, a wake for it, and R was never given the review.
async function assertRefused(e, step, reviewOfId, why) {
  const err = stepErr(e, step);
  assert.match(err, /E_SELF_REVIEW/, `the ${step} step ended in the self-review exception: ${JSON.stringify(M.stepsOf(e).map((s) => `${s.step}:${s.outcome}`))}`);
  assert.match(err, why);
  assert.match(err, /different worker/, 'it names its remedy');
  const wakes = await e.poll();
  assert.strictEqual(wakes.length, 1, JSON.stringify(wakes));
  assert.strictEqual(wakes[0].exception, 'E8');
  assert.strictEqual(wakes[0].field, step);
  assert.match(wakes[0].text, /assign another reviewer(, then integrate the fix once it holds)?\. Halted\.$/);
  assert.ok(Buffer.byteLength(wakes[0].text) <= 221, `${Buffer.byteLength(wakes[0].text)} bytes`);
  assert.deepStrictEqual((await reviewsOn(e, reviewOfId)).filter((r) => M.leaseOf(e, r.id) && M.leaseOf(e, r.id).holder === 'R').length, 0, 'R holds no review of it');
}

const PLAN = { review: { worker: 'R' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };

test('path 1: R edits an owned file while refuting; belay commits it for a Codex builder; R is refused the fix\'s re-review and it does not merge', async () => {
  const e = await M.env({ label: 'rw-p1' });
  try {
    const { repo, t, wt, rx, first } = await scene(e, { plan: PLAN, act: (wt) => fs.appendFileSync(path.join(wt, 'a.txt'), 'R WAS HERE\n') });
    assert.strictEqual(verdictOf(first).detail.tree_changed, true, 'the flag is raised');
    assert.strictEqual(verdictOf(first).executable, true, 'its own refutation is still judged: it judges what the builder handed in');
    assert.strictEqual(verdictOf(first).detail.verdict, 'refuted');
    await e.tick(); // the fix, to the builder, in X's tree
    const [{ id: fixId }] = M.fixesOf(e, t.id);
    fs.appendFileSync(path.join(wt, 'a.txt'), 'fix by B\n');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fixId).id, reason: 'done', result: { summary: 'fix a.txt' } });
    const made = await HC.commitFor({ id: 'B', substrate: 'codex', worktree: wt }, await M.rowOf(e, fixId));
    assert.strictEqual(made.made, true);
    await e.h.task.recordCommit({ task_id: fixId, worker_id: 'B', lease_id: M.leaseOf(e, fixId).id, commit: made }); // the commit belay made takes what R left: the fact is settled here
    assert.strictEqual((await evalIn(e, fixId, wt)).state, 'done');
    await e.tick(); // the re_review step: to the refuter
    // The naming of the commit has one wall-clock deadline in the product (SETTLE_BUDGET_MS): on a slow host it can run out, and the refusal then says no
    // commit is known. Either wording refuses; a commit that is named must be the builder's. The naming itself is checked below without a deadline.
    const commit = git(wt, 'rev-parse', 'HEAD');
    await assertRefused(e, 're_review', fixId, /worker R left a.txt in the tree of .*, and (?:commit [0-9a-f]{12} took it|no commit is known to have taken it)/);
    const named = /and commit ([0-9a-f]{12}) took it/.exec(stepErr(e, 're_review'));
    if (named) assert.strictEqual(named[1], commit.slice(0, 12), 'the commit named is the one belay made');
    assert.deepStrictEqual(await decide((await M.rowOf(e, rx.id)).handoff.tree), [{ path: 'a.txt', commit }], 'without a deadline the commit that took a.txt is named');
    assert.ok(!(await M.rowOf(e, t.id)).integration || (await M.rowOf(e, t.id)).integration.state !== 'merged', 'X did not merge');
    assert.ok(!git(repo, 'branch', '--list', BRANCH).includes('belay/integrate') || !git(repo, 'show', `${BRANCH}:a.txt`).includes('R WAS HERE'), 'R\'s line is not on the integration branch');
  } finally { await e.close(); }
});

test('path 2: R commits in X\'s tree while refuting, the builder commits on top; R is refused the fix\'s re-review', async () => {
  const e = await M.env({ label: 'rw-p2' });
  try {
    const { repo, t, wt } = await scene(e, { plan: PLAN, act: (wt) => { write(wt, 'r.txt', 'written by R\n'); commit(wt, 'R commit'); } });
    await e.tick();
    const [{ id: fixId }] = M.fixesOf(e, t.id);
    write(wt, 'a.txt', 'a fixed\n'); commit(wt, 'fix');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fixId).id, reason: 'done', result: { summary: 'fix' } });
    assert.strictEqual((await evalIn(e, fixId, wt)).state, 'done');
    await e.tick();
    await assertRefused(e, 're_review', fixId, /worker R committed on the branch of .*HEAD moved while it judged/);
    assert.ok(!(git(repo, 'branch', '--list', BRANCH) && files(repo).includes('r.txt')), 'R\'s commit is not on an integration branch');
  } finally { await e.close(); }
});

test('path 3: R commits while holding X with a should-fix; the same-tree follow-up carries it; R, the raiser, is refused the follow-up\'s re-check', async () => {
  const e = await M.env({ label: 'rw-p3' });
  try {
    const plan = { ...M.PLAN, review: { worker: 'R' }, follow_up: 'plan' };
    const hold = { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', clause: 'a', note: 'tidy' }] };
    const { repo, t, wt, first } = await scene(e, { plan, act: (wt) => { write(wt, 'r.txt', 'written by R\n'); commit(wt, 'R commit'); }, result: hold });
    assert.strictEqual(verdictOf(first).detail.tree_changed, true);
    assert.strictEqual(first.state, 'done', 'its own hold is judged');
    await e.tick(); await e.tick(); // the work merges at the judged commit; the plan makes the follow-up for the builder, in the same tree
    const fu = (await M.rowsOf(e)).find((x) => x.follows_up);
    assert.ok(fu, 'a follow-up was made');
    write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fu.id).id, reason: 'done', result: { summary: 'follow-up' } });
    assert.strictEqual((await evalIn(e, fu.id, wt)).state, 'done');
    await e.tick();
    await assertRefused(e, 'review', fu.id, /worker R committed on the branch of /);
    const fuRow = await M.rowOf(e, fu.id);
    assert.ok(!fuRow.integration || fuRow.integration.state !== 'merged', 'the follow-up did not merge');
    assert.ok(!files(repo).includes('r.txt'), 'R\'s commit did not reach the merged head');
  } finally { await e.close(); }
});

test('refuse-before-revive: a retired R that wrote in the tree is not restarted only to be refused the re-review', async () => {
  const e = await M.env({ label: 'rw-revive' });
  try {
    const { t, wt } = await scene(e, { plan: PLAN, act: (wt) => fs.appendFileSync(path.join(wt, 'a.txt'), 'R WAS HERE\n') });
    // a second work on the same branch, whose plan names R as its reviewer; R is retired
    const y = await e.orch.task.create({ spec: 'more work in the tree', acceptance: M.PASS, tree_of: t.id, policy: { ...M.PLAN, review: { worker: 'R' } } });
    write(wt, 'y.txt', 'y\n'); commit(wt, `task ${y.id}`);
    assert.strictEqual((await M.handBack(e, 'B2', y, undefined, wt)).state, 'done');
    await e.orch.worker.write({ id: 'R', state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'retire' });
    const calls = [];
    const restartWorker = async (id) => { calls.push(id); };
    await e.exec({ restartWorker, spawnFor: () => async () => { throw new Error('a named step must not spawn'); } }).tick();
    const step = M.stepsOf(e).find((s) => s.step === 'review' && s.outcome === 'exception' && /E_SELF_REVIEW/.test(s.error || ''));
    assert.ok(step, JSON.stringify(M.stepsOf(e).map((s) => `${s.step}:${s.outcome}:${String(s.error || '').slice(0, 80)}`)));
    assert.match(step.error, /E_SELF_REVIEW: worker R left a.txt in the tree of .*R was not restarted/);
    assert.deepStrictEqual(calls, [], 'refused before the worker was woken');
    assert.strictEqual((await reviewsOn(e, y.id)).length, 0, 'no review task was made');
  } finally { await e.close(); }
});

test('a snapshot that could not be read whole (changed: null on a known tree) counts as a write: R is refused the re-review', async () => {
  const e = await M.env({ label: 'rw-null' });
  try {
    let moved = null;
    const { t, wt, first } = await scene(e, { plan: PLAN, act: (wt) => { moved = `${wt}.away`; fs.renameSync(wt, moved); } }); // the tree is gone when R hands back
    fs.renameSync(moved, wt);
    const tree = verdictOf(first).detail.tree;
    assert.strictEqual(tree.changed, null, JSON.stringify(tree));
    assert.ok(tree.worktree, 'the tree was known at the grant');
    assert.strictEqual(verdictOf(first).executable, true, 'the first verdict is still judged');
    await e.tick();
    const [{ id: fixId }] = M.fixesOf(e, t.id);
    write(wt, 'a.txt', 'a fixed\n'); commit(wt, 'fix');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fixId).id, reason: 'done', result: { summary: 'fix' } });
    assert.strictEqual((await evalIn(e, fixId, wt)).state, 'done');
    await e.tick();
    const err = stepErr(e, 're_review');
    assert.match(err, /E_SELF_REVIEW/);
    assert.match(err, /unreadable, so a write cannot be ruled out/);
    assert.match(err, /different worker/);
  } finally { await e.close(); }
});

test('a reviewer that changed nothing still re-reviews the fix and the work merges, as before', async () => {
  const e = await M.env({ label: 'rw-clean' });
  try {
    const { repo, t, wt, first } = await scene(e, { plan: PLAN });
    assert.strictEqual(verdictOf(first).detail.tree_changed, false);
    await e.tick();
    const [{ id: fixId }] = M.fixesOf(e, t.id);
    write(wt, 'a.txt', 'a fixed\n'); commit(wt, 'fix');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fixId).id, reason: 'done', result: { summary: 'fix' } });
    assert.strictEqual((await evalIn(e, fixId, wt)).state, 'done');
    await e.tick();
    const reF = (await reviewsOn(e, fixId))[0];
    assert.strictEqual(M.leaseOf(e, reF.id).holder, 'R', 'the refuter re-reviews');
    await (await e.worker('R')).lease.release({ lease_id: M.leaseOf(e, reF.id).id, reason: 'done', result: HOLD });
    assert.strictEqual(verdictOf(await evalIn(e, reF.id, e.dir)).executable, true);
    await e.tick();
    assert.strictEqual((await M.rowOf(e, t.id)).integration.state, 'merged');
    assert.ok(files(repo).includes('a.txt'));
  } finally { await e.close(); }
});

test('history: R wrote under a review whose row was then reassigned and handed back clean by another worker; R is still refused a later review', async () => {
  const e = await M.env({ label: 'rw-history' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'B', t, undefined, wt)).state, 'done');
    const rv = await e.orch.task.create({ spec: 'review', depends_on: [t.id], acceptance: { verdict: true } });
    const R = await e.worker('R'); const O = await e.worker('other');
    const a1 = await e.orch.task.assign({ task_id: rv.id, worker_id: 'R' });
    write(wt, 'r.txt', 'by R\n');
    await R.lease.release({ lease_id: a1.new_lease.id, reason: 'done', result: HOLD });
    const a2 = await e.orch.task.assign({ task_id: rv.id, worker_id: 'other' });
    await O.lease.release({ lease_id: a2.new_lease.id, reason: 'done', result: HOLD });
    const cur = await M.rowOf(e, rv.id);
    assert.strictEqual(cur.handoff.by, 'other', 'the current hand-back is the other worker\'s');
    const rv2 = await e.orch.task.create({ spec: 'review again', depends_on: [t.id], acceptance: { verdict: true } });
    await assert.rejects(e.orch.task.assign({ task_id: rv2.id, worker_id: 'R' }), (err) => err.code === 'E_SELF_REVIEW' && /left r.txt in the tree of/.test(err.message) && /different worker/.test(err.message));
  } finally { await e.close(); }
});

test('a grant snapshot that was never attached leaves changed: null with no worktree, and R who committed is still refused the re-review', async () => {
  const e = await M.env({ label: 'rw-nogrant' });
  const orig = RT.snapshot;
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 2 });
    await e.worker('R');
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'B', t, undefined, wt)).state, 'done');
    RT.snapshot = async () => { throw new Error('EBUSY: locked'); }; // the grant's snapshot fails
    await e.tick();
    RT.snapshot = orig;
    const [rx] = await reviewsOn(e, t.id);
    assert.strictEqual(M.leaseOf(e, rx.id).holder, 'R');
    write(wt, 'r.txt', 'by R\n'); commit(wt, 'R commit');
    await (await e.worker('R')).lease.release({ lease_id: M.leaseOf(e, rx.id).id, reason: 'done', result: REFUTE });
    const first = verdictOf(await evalIn(e, rx.id, e.dir));
    assert.strictEqual(first.detail.tree.changed, null, JSON.stringify(first.detail.tree));
    assert.ok(!first.detail.tree.worktree, 'the hand-back kept no worktree');
    assert.strictEqual(first.executable, true, 'its own hand-back is still judged');
    await e.tick();
    const [{ id: fixId }] = M.fixesOf(e, t.id);
    write(wt, 'a.txt', 'a fixed\n'); commit(wt, 'fix');
    await (await e.worker('B')).lease.release({ lease_id: M.leaseOf(e, fixId).id, reason: 'done', result: { summary: 'fix' } });
    assert.strictEqual((await evalIn(e, fixId, wt)).state, 'done');
    await e.tick();
    assert.match(stepErr(e, 're_review'), /E_SELF_REVIEW.*unreadable, so a write cannot be ruled out/);
    assert.ok(!git(repo, 'branch', '--list', BRANCH) || !files(repo).includes('r.txt'), 'R\'s commit is not on an integration branch');
  } finally { RT.snapshot = orig; await e.close(); }
});