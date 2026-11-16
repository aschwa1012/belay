'use strict';
require('../helpers/tmp.cjs');
// policy-escalation-lift.test.cjs -- an escalation's halt is lifted by an orchestrator's amend of the task or its evaluation to done, not only by a
// re-assign, a cancel or a plan amend. The REAL core, executor and derive/haltedIds: the incident's sequence (a scope escalation with a failing
// release evaluation, an amend of the acceptance, an evaluation to done, a refuting review, the fix, its re-review), a fix the orchestrator already
// made for the review (no second fix), and the facts that lift nothing (no answer, a worker's own rows).
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const EA = require('../../src/run/escalation-answer.cjs');
const { env, stepRows, tasksNow, RUN, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const FAIL = { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] };
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const PLAN = { review: { worker: 'rv' }, ...REST };

async function derived(e) {
  const tasks = await tasksNow(e);
  const exceptions = PW.derive({ runId: RUN, tasks, integrations: [], steps: (await e.h.policy.list({})).rows, failures: [], revisions: await PW.readRevisions(e.h.policy, RUN, tasks) });
  return { exceptions, halted: PW.haltedIds(exceptions, tasks), tasks };
}
// The builder hands back with a scope escalation and a failing check: belay's release evaluation leaves the task released.
async function escalated(e) {
  const work = await e.orch.task.create({ spec: 'write a.txt', acceptance: FAIL, policy: PLAN });
  const w = await e.worker('builder-1');
  const a = await e.orch.task.assign({ task_id: work.id, worker_id: 'builder-1' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h', escalate: { kind: 'scope', reason: 'I changed b.txt, outside files_owned' } } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: work.id, worktree: e.dir, trigger: 'release' })).state, 'released');
  return work;
}
// The orchestrator's answer: amend the acceptance, evaluate by hand.
async function answerByAmend(e, work) {
  await e.orch.task.create({ id: work.id, amend: true, acceptance: PASS });
  assert.strictEqual((await e.orch.task.evaluate({ task_id: work.id, worktree: e.dir })).state, 'done');
}
async function refute(e, work) {
  const review = await e.orch.task.create({ spec: 'review it', acceptance: { verdict: true }, depends_on: [work.id] });
  const rv = await e.worker('rv');
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: 'rv' });
  await rv.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: REFUTED });
  await e.h.task.evaluate({ task_id: review.id, worktree: e.dir, trigger: 'release' });
  return review;
}
const fixesOf = (e, id) => e.raw('SELECT DISTINCT id FROM task WHERE repairs = ?', id).map((r) => r.id);

test('an unanswered escalation halts and wakes once; the plan takes no step on it', async () => {
  const e = await env('esc-lift-unanswered');
  try {
    const work = await escalated(e);
    const d = await derived(e);
    assert.deepStrictEqual(d.exceptions.filter((x) => x.exception === 'escalation').map((x) => [x.task_id, !!x.lifted]), [[work.id, false]]);
    assert.ok(d.halted.has(work.id));
    assert.deepStrictEqual((await e.exec().tick()).steps, []);
    assert.deepStrictEqual(stepRows(e), []);
    const watcher = PW.createPolicyWatcher({ core: e.h, runId: RUN, enabled: true });
    assert.strictEqual((await watcher.poll()).filter((x) => x.exception === 'escalation').length, 1);
    assert.strictEqual((await watcher.poll()).filter((x) => x.exception === 'escalation').length, 0, 'once');
  } finally { await e.close(); }
});

test('the incident: amend, evaluate to done, a refuting review, then the fix and its re-review are taken', async () => {
  const e = await env('esc-lift-incident');
  try {
    const work = await escalated(e);
    assert.ok((await derived(e)).halted.has(work.id));
    await answerByAmend(e, work);
    { const d = await derived(e); assert.ok(!d.halted.has(work.id), 'the halt is lifted ' + JSON.stringify(d.exceptions.map((x) => [x.exception, x.task_id, x.lifted, x.detail]))); }
    await refute(e, work);
    const x = e.exec();
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['fix', 'done']], 'the fix step is taken');
    const [fix] = fixesOf(e, work.id);
    const w = await e.worker('builder-1');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fix)[0];
    await w.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: fix, worktree: e.dir, trigger: 'release' })).state, 'done');
    assert.ok(!(await derived(e)).halted.has(fix), 'the fix is not halted either');
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['re_review', 'done']], 'the re-review step is taken');
    assert.strictEqual(fixesOf(e, work.id).length, 1);
  } finally { await e.close(); }
});

test('a fix the orchestrator already made for the review is the one the plan assigns: no second fix', async () => {
  const e = await env('esc-lift-hand-fix');
  try {
    const work = await escalated(e);
    await answerByAmend(e, work);
    const review = await refute(e, work);
    const made = await e.orch.task.fixFromReview({ review_id: review.id });
    assert.deepStrictEqual(fixesOf(e, work.id), [made.id]);
    await e.exec().tick();
    assert.deepStrictEqual(fixesOf(e, work.id), [made.id], 'the plan made no second fix for the review');
    const lease = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC', made.id)[0];
    assert.ok(lease && lease.holder === 'builder-1', 'the orchestrator\'s open fix is the one the plan assigns');
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'fix').length, 1);
  } finally { await e.close(); }
});

test('a fix the orchestrator made and has already had done and evaluated is not answered by a second fix', async () => {
  const e = await env('esc-lift-done-fix');
  try {
    const work = await escalated(e);
    await answerByAmend(e, work);
    const review = await refute(e, work);
    const made = await e.orch.task.fixFromReview({ review_id: review.id, worker_id: 'builder-1' });
    const w = await e.worker('builder-1');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', made.id)[0];
    await w.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: made.id, worktree: e.dir, trigger: 'release' })).state, 'done');
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => s.step).filter((s) => s === 'fix'), [], 'no fix step for a review a done fix answers');
    assert.deepStrictEqual(fixesOf(e, work.id), [made.id], 'the work has the one fix');
  } finally { await e.close(); }
});

test('what lifts nothing: no orchestrator row after the hand-back, a worker\'s entry, belay\'s own evaluation, an evaluation that did not pass', () => {
  const base = { id: 'T', state: 'released', handoff: { at: 100, by: 'b', result: { escalate: { kind: 'scope', reason: 'r' } } }, written_by: 'builder-1', written_at: 150 };
  assert.strictEqual(EA.answered(base), false, 'a message or any row that is not the orchestrator\'s answer');
  assert.strictEqual(EA.answered({ ...base, amended: [{ at: 120, by: 'builder-1' }] }), false, 'a worker\'s entry');
  assert.strictEqual(EA.answered({ ...base, amended: [{ at: 90, by: 'orchestrator' }] }), false, 'an amend before the hand-back');
  assert.strictEqual(EA.answered({ ...base, state: 'done', results: { trigger: 'release', evaluated_at: 120 } }), false, 'belay\'s release evaluation');
  assert.strictEqual(EA.answered({ ...base, results: { evaluated_at: 120 } }), false, 'not done');
  assert.strictEqual(EA.answered({ ...base, state: 'done', results: { evaluated_at: 90 } }), false, 'an evaluation before the hand-back');
  assert.strictEqual(EA.answered({ ...base, amended: [{ at: 120, by: 'orchestrator' }] }), true);
  assert.strictEqual(EA.answered({ ...base, state: 'done', results: { evaluated_at: 120 } }), true);
  assert.strictEqual(EA.answered({ ...base, written_by: 'orchestrator', state: 'assigned', written_at: 120 }), true, 'a re-assign, as before');
});
