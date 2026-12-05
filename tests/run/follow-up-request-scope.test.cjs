'use strict';
require('../helpers/tmp.cjs');
// follow-up-request-scope.test.cjs -- what a request is for, exactly. A review over several works is asked for and answered per work, as the plan counts it (another
// work's follow-up does not answer this work's request, in either order); a follow-up the orchestrator made by hand is not driven by the plan, so a request on its review is
// refused with a remedy that works; and a request does not answer a failed step, so it lifts no halt. Through the real core; the halt is read from rows.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const DS = require('../../src/run/done-summary.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const test = guarded(nodeTest);

// Works A and B under a plan that follows up. A's one follow-up is used (by hand, from an earlier review); B has one left. Review R over both holds with a should-fix finding for each.
async function two(e) {
  await e.orch.run.attach({ adapter_pid: process.pid, max_follow_ups: 1 });
  await e.worker('rv2'); await e.worker('rv');
  const A = await e.orch.task.create({ spec: 'work a', acceptance: M.PASS, policy: F.PLAN });
  const B = await e.orch.task.create({ spec: 'work b', acceptance: M.PASS, policy: F.PLAN });
  await M.handBack(e, 'bA', A); await M.handBack(e, 'bB', B);
  const { review: ra0 } = await M.reviewed(e, A, 'ra0', 'holds', { findings: F.should('a0'), judge: 'rv' });
  await e.orch.task.fixFromReview({ review_id: ra0.id, follow_up: true });
  const R = await e.orch.task.create({ spec: 'review a and b', depends_on: [A.id, B.id], acceptance: { verdict: true } });
  await M.handBack(e, 'rv', R, { summary: 'both hold', verdicts: { [A.id]: { verdict: 'holds', findings: F.should('a gap') }, [B.id]: { verdict: 'holds', findings: F.should('b gap') } } });
  return { A, B, R };
}
const open = async (e) => {
  const all = await M.rowsOf(e), byId = new Map(all.map((t) => [t.id, t]));
  return DS.summaryOf({ runId: M.RUN, all, byId, tasks: all.filter((t) => t.run_id === M.RUN && t.state !== 'cancelled'), shouldFix: [], integrates: true }).follow_up_requests_open || [];
};

test('a request for work A stays open when work B gets its own follow-up from the same review', async () => {
  const e = await M.env({ label: 'furs-a' });
  try {
    const { A, B, R } = await two(e);
    const ask = await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: A.id });
    assert.strictEqual(ask.follow_up_requested.task_id, A.id);
    assert.deepStrictEqual((await open(e)).map((x) => [x.review, x.root]), [[R.id, A.id]]);
    const fb = await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: B.id });
    assert.strictEqual(fb.follows_up.root, B.id);
    assert.deepStrictEqual((await open(e)).map((x) => [x.review, x.root]), [[R.id, A.id]], 'B\'s follow-up does not close A\'s request');
    const again = await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: A.id });
    assert.strictEqual(again.existing, true);
    assert.strictEqual(again.follow_up_requested.root, A.id);
  } finally { await e.close(); }
});

test('a request for work A is accepted after work B got its own follow-up from the same review, and each work keeps its own request', async () => {
  const e = await M.env({ label: 'furs-b' });
  try {
    const { A, B, R } = await two(e);
    await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: B.id });
    const ask = await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: A.id });
    assert.strictEqual(ask.follow_up_requested.root, A.id, 'recorded, not refused as answered');
    assert.deepStrictEqual((await open(e)).map((x) => x.root), [A.id]);
    // B's own follow-up is within its cap and the cap lift is A's alone: a second one for B is still past the limit
    const rows = (await M.rowsOf(e)).filter((t) => t.id === R.id);
    assert.strictEqual(Object.keys(rows[0].results.follow_up_requests).join(), A.id);
  } finally { await e.close(); }
});

test('a request on the review of a follow-up the orchestrator made by hand is refused, and the remedy named works', async () => {
  const e = await M.env({ label: 'furs-hand' });
  try {
    const s = await F.held(e, { cap: 1 });
    const fu1 = await e.orch.task.fixFromReview({ review_id: s.review.id, follow_up: true }); // by hand, within the limit
    const tree = fu1.worktree.path;
    F.write(tree, 'fu1.txt', 'x\n'); F.commit(tree, 'fu1');
    assert.strictEqual((await M.handBack(e, 'builder-2', fu1, undefined, tree)).state, 'done');
    const { review: r1 } = await M.reviewed(e, fu1, 'r1', 'holds', { findings: F.should('fu1 gap'), judge: 'rv' });
    await assert.rejects(e.orch.task.fixFromReview({ review_id: r1.id, follow_up: true }), (x) => x.code === 'E_FOLLOW_UPS' && /made by you with no plan/.test(x.message) && /task_create/.test(x.message));
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_requests%'")[0].n, 0, 'nothing written');
    const made = await e.orch.task.create({ spec: 'work fu1\'s findings', acceptance: M.PASS }); // the remedy the refusal names
    assert.strictEqual(made.state, 'open');
  } finally { await e.close(); }
});

// A hand follow-up, built and held; `refute`: its review refutes it, the orchestrator makes the fix, and the request is on the fix's review.
async function handFollowUp(e, { refute }) {
  const s = await F.held(e, { cap: 1 });
  const fu1 = await e.orch.task.fixFromReview({ review_id: s.review.id, follow_up: true }); // by hand, within the limit
  const tree = fu1.worktree.path;
  F.write(tree, 'fu1.txt', 'x\n'); F.commit(tree, 'fu1');
  assert.strictEqual((await M.handBack(e, 'builder-2', fu1, undefined, tree)).state, 'done');
  if (!refute) return { s, fu1, review: (await M.reviewed(e, fu1, 'r1', 'holds', { findings: F.should('fu1 gap'), judge: 'rv' })).review };
  const { review: r1 } = await M.reviewed(e, fu1, 'r1', 'refuted', { judge: 'rv' });
  const fix = await e.orch.task.fixFromReview({ review_id: r1.id });
  F.write(tree, 'fix.txt', 'y\n'); F.commit(tree, 'fix');
  assert.strictEqual((await M.handBack(e, 'builder-2', fix, undefined, tree)).state, 'done');
  return { s, fu1, review: (await M.reviewed(e, fix, 'rf', 'holds', { findings: F.should('fix gap'), judge: 'rv' })).review };
}
const noRequest = (e) => assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE results LIKE '%follow_up_requests%'")[0].n, 0, 'nothing written');

test('a request on the review of a FIX of a follow-up the orchestrator made by hand is refused too', async () => {
  const e = await M.env({ label: 'furs-handfix' });
  try {
    const h = await handFollowUp(e, { refute: true });
    await assert.rejects(e.orch.task.fixFromReview({ review_id: h.review.id, follow_up: true }), (x) => x.code === 'E_FOLLOW_UPS' && /made by you with no plan/.test(x.message) && /task_create/.test(x.message));
    noRequest(e);
  } finally { await e.close(); }
});

test('a hand follow-up later given a plan is driven by the plan: a request on its review is accepted', async () => {
  const e = await M.env({ label: 'furs-handplan' });
  try {
    const h = await handFollowUp(e, { refute: false });
    await assert.rejects(e.orch.task.fixFromReview({ review_id: h.review.id, follow_up: true }), (x) => x.code === 'E_FOLLOW_UPS', 'refused while it has no plan');
    await e.orch.task.create({ id: h.fu1.id, amend: true, policy: F.PLAN }); // the remedy the refusal names
    const ask = await e.orch.task.fixFromReview({ review_id: h.review.id, follow_up: true });
    assert.strictEqual(ask.follow_up_requested.root, h.s.t.id);
  } finally { await e.close(); }
});

// The halt: a step on W failed. The orchestrator's own review of W made after that is an act and lifts it; a request on a review re-versions the row, and must neither lift a
// halt (a request alone) nor restore one (an act made before the request).
const RR = require('../../src/run/policy-rounds.cjs');
async function halts(e) {
  const tasks = await M.rowsOf(e);
  const ex = PW.derive({ runId: M.RUN, tasks, integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows, rounds: { caps: RR.capsOf({}) } });
  return { halted: [...PW.haltedIds(ex, tasks)], ex: ex.map((x) => [x.exception, !!x.lifted]) };
}
async function failedStep(e, s) {
  const { row } = await e.h.policy.claim({ claimant_pid: process.pid, step: 'build', trigger: { table: 'task', id: s.t.id, seq: 9000001 }, task_id: s.t.id });
  await e.h.policy.finish({ seq: row.seq, outcome: 'exception', error: 'the step failed' });
}

test('an act made before a request stays an act: a review the orchestrator made after the failure, then requested, still lifts the halt and the work merges', async () => {
  const e = await M.env({ label: 'furs-lift' });
  try {
    const s = await F.held(e, { cap: 0 });
    await failedStep(e, s);
    assert.deepStrictEqual((await halts(e)).halted, [s.t.id], 'the premise: halted');
    const { review: r2 } = await M.reviewed(e, s.t, 'r2', 'holds', { findings: F.should('second'), judge: 'rv' });
    assert.deepStrictEqual((await halts(e)).halted, [], 'the orchestrator\'s review lifts it');
    assert.ok((await e.orch.task.fixFromReview({ review_id: r2.id, follow_up: true })).follow_up_requested);
    assert.deepStrictEqual((await halts(e)).halted, [], 'the request does not bring the halt back');
    for (let i = 0; i < 4; i++) await e.tick();
    assert.strictEqual(((await M.rowOf(e, s.t.id)).integration || {}).state, 'merged', `W merges: ${JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome]))}`);
  } finally { await e.close(); }
});

test('a request alone is not an act: on a review made before the failure it lifts no halt', async () => {
  const e = await M.env({ label: 'furs-nolift' });
  try {
    const s = await F.held(e, { cap: 0 });
    await failedStep(e, s);
    assert.ok((await e.orch.task.fixFromReview({ review_id: s.review.id, follow_up: true })).follow_up_requested);
    const h = await halts(e);
    assert.deepStrictEqual(h.halted, [s.t.id], JSON.stringify(h));
  } finally { await e.close(); }
});

// The same rule on rows: the version a request replaced decides, and a later version that is not a request's counts as itself.
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold', follow_up: 'plan' };
const res = { trigger: 'release', executable: true, passed: true, checks: [], evaluated_at: 5 };
const A = { id: 'A', seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, handoff: { by: 'b1', at: 4 }, review: { review_id: 'RA', state: 'holds' }, integration: { state: 'merged', passed: true, checks_passed: true }, results: res };
const RA = (over) => ({ id: 'RA', seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: null, lease: null, acceptance: { verdict: true }, handoff: { by: 'rv' }, written_by: 'orchestrator', written_at: 200, acted_by: null, results: { ...res, checks: [{ kind: 'verdict', executable: true, passed: true }], ...over } });
const step = { seq: 1, run_id: RUN, task_id: 'A', step: 'build', trigger_table: 'task', trigger_id: 'A', trigger_seq: 9, outcome: 'exception', error: 'the task could not be assigned', at: 100, finished_at: 101 };
const halted = (rowRA) => { const s = { runId: RUN, tasks: [A, rowRA], integrations: [], steps: [step], rounds: { caps: require('../../src/run/policy-rounds.cjs').capsOf({}) } }; return PW.haltedIds(PW.derive(s), s.tasks).size; };

test('a request on a review over several works survives the review being evaluated again', async () => {
  const e = await M.env({ label: 'furs-reeval' });
  try {
    await e.orch.run.attach({ adapter_pid: process.pid, max_follow_ups: 0 });
    await e.worker('rv2'); await e.worker('rv');
    const A = await e.orch.task.create({ spec: 'work a', acceptance: M.PASS, policy: F.PLAN });
    const B = await e.orch.task.create({ spec: 'work b', acceptance: M.PASS, policy: F.PLAN });
    await M.handBack(e, 'bA', A); await M.handBack(e, 'bB', B);
    const R = await e.orch.task.create({ spec: 'review a and b', depends_on: [A.id, B.id], acceptance: { verdict: true } });
    const rr = await M.handBack(e, 'rv', R, { summary: 'a holds, b does not', verdicts: { [A.id]: { verdict: 'holds', findings: F.should('a gap') }, [B.id]: { verdict: 'refuted', findings: [{ severity: 'blocking', clause: 'x', note: 'b is wrong' }] } } });
    assert.notStrictEqual(rr.state, 'done', 'the premise: one refuted, so the review can be judged again');
    const ask = await e.orch.task.fixFromReview({ review_id: R.id, follow_up: true, repairs: A.id });
    assert.strictEqual(ask.follow_up_requested.root, A.id);
    await F.evalIn(e, R.id, e.dir); // judged again
    const row = await M.rowOf(e, R.id);
    assert.deepStrictEqual(Object.keys(row.results.follow_up_requests || {}), [A.id], 'the request is still on the row');
    assert.deepStrictEqual((await open(e)).map((x) => x.root), [A.id], 'and in the done summary');
  } finally { await e.close(); }
});

test('the summary names the judged follow-up itself as the blocker of a request on its review', async () => {
  const e = await M.env({ label: 'furs-blocker' });
  try {
    const s = await F.held(e, { cap: 1 });
    await e.tick(); // the work merges
    assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    const [f1] = await F.followUps(e);
    await F.handIn(e, f1.id, s.wt, 'f1.txt');
    assert.deepStrictEqual(F.names(await e.tick()).filter((x) => x[0] === 'review'), [['review', 'done']]);
    const r2 = await F.reviewOf(e, f1.id), l = M.leaseOf(e, r2.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'holds', findings: F.should('f1 misses a case') } });
    await F.evalIn(e, r2.id, e.dir);
    await e.orch.task.fixFromReview({ review_id: r2.id, follow_up: true });
    const [q] = await open(e);
    assert.ok(q && q.root === s.t.id && q.task === f1.id && q.blocking_task_id === f1.id, `the unmerged follow-up is the blocker: ${JSON.stringify(q)}`);
  } finally { await e.close(); }
});

const asked = (at, over) => ({ follow_up_requests: { A: { at, run_id: RUN, root: 'A', task_id: 'A', over } } });
test('on rows: a request is judged by the version it replaced; a later act on the same review row counts', () => {
  assert.strictEqual(halted(RA({})), 0, 'the premise: a review row the orchestrator wrote after the failure lifts the halt');
  assert.strictEqual(halted(RA(asked(200, { written_by: 'orchestrator', written_at: 150, acted_by: null }))), 0, 'a request on a review made after the failure: the act stands');
  assert.strictEqual(halted(RA(asked(200, { written_by: 'orchestrator', written_at: 50, acted_by: null }))), 1, 'a request on a review made before the failure: no act');
  assert.strictEqual(halted(RA(asked(200, { written_by: 'policy', written_at: 150, acted_by: 'policy' }))), 1, 'a request on a review the plan made: no act');
  assert.strictEqual(halted({ ...RA(asked(150, { written_by: 'orchestrator', written_at: 50, acted_by: null })), written_at: 300 }), 0, 'a later write by the orchestrator, not a request\'s version, is an act');
});
