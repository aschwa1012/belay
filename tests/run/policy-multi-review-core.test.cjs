'use strict';
require('../helpers/tmp.cjs');
// policy-multi-review-core.test.cjs — a review over several tasks against the REAL core: the claim of a fix is on the covered work at the
// review's seq and the core accepts it (and refuses a claim on anything else), a refuted review makes one fix per work, each assigned to that
// work's own builder; and several works whose plans name one reviewer worker get one review task each, which the reviewer takes in turn.
// No model, no sleep: every wait is on the event it needs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, workDone, stepRows, reviewsOf, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const HOLDS = { verdict: 'holds', summary: 'fine', findings: [] };
const PLAN = { review: { worker: 'rv' }, ...REST };

// The orchestrator's own review over `works`, taken by `rv`, who hands back `result`; belay evaluates it as the run manager does.
async function multiReview(e, works, result, rv = 'rv') {
  const r = await e.orch.task.create({ spec: `review ${works.join(' and ')}`, depends_on: works, acceptance: { verdict: true } });
  const w = await e.worker(rv);
  const a = await e.orch.task.assign({ task_id: r.id, worker_id: rv });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  const done = await e.h.task.evaluate({ task_id: r.id, worktree: e.dir, trigger: 'release' });
  return { review: r, done };
}

test('refuted over A and B: one fix per work through the real core, each assigned to its own work\'s builder, and no exception', async () => {
  const e = await env('multi-refuted');
  try {
    const a = await workDone(e, PLAN, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, PLAN, { builder: 'builder-2', label: 'b' });
    const { review } = await multiReview(e, [a.work.id, b.work.id], REFUTED);
    const tasks = await tasksNow(e);
    assert.deepStrictEqual(tasks.filter((t) => [a.work.id, b.work.id].includes(t.id)).map((t) => t.review.state), ['refuted', 'refuted'], 'one verdict applies to every task the review judged');
    assert.deepStrictEqual(due({ runId: 'test-run', tasks, integrations: [], steps: [] }).filter((c) => c.step === 'fix').map((c) => [c.task_id, c.worker, c.trigger.id]), [[a.work.id, 'builder-1', a.work.id], [b.work.id, 'builder-2', b.work.id]], 'a claim per work, and each work\'s own builder');
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['fix', a.work.id, 'done'], ['fix', b.work.id, 'done']], JSON.stringify(stepRows(e).map((s) => s.error)));
    const fixes = (await tasksNow(e)).filter((t) => t.repairs);
    assert.deepStrictEqual(fixes.map((f) => [f.repairs, f.depends_on[0], f.lease && f.lease.holder, f.acted_by]), [[a.work.id, a.work.id, 'builder-1', 'policy'], [b.work.id, b.work.id, 'builder-2', 'policy']]);
    assert.strictEqual(reviewsOf(e, a.work.id).length, 1, 'the one review the orchestrator made: the plan made none');
    assert.deepStrictEqual(stepRows(e).map((s) => s.outcome), ['done', 'done'], 'no exception');
    assert.deepStrictEqual((await e.exec().tick()).steps, [], 'level-triggered');
    // The core still refuses a policy fix whose claim is on some other task: the claim must name the review or a work it judged.
    const stray = await e.h.policy.claim({ step: 'fix', trigger: { table: 'task', id: 'no-such', seq: review.seq }, task_id: a.work.id });
    await assert.rejects(() => e.h.policyAs(stray.row.seq).task.fixFromReview({ review_id: review.id, repairs: a.work.id }), (x) => x.code === 'E_ARGS' && /was claimed on/.test(x.message));
  } finally { await e.close(); }
});

test('holds over A and B: both works are due to merge, each on its own claim', async () => {
  const e = await env('multi-holds');
  try {
    const a = await workDone(e, PLAN, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, PLAN, { builder: 'builder-2', label: 'b' });
    const { review } = await multiReview(e, [a.work.id, b.work.id], HOLDS);
    const tasks = await tasksNow(e);
    const ints = due({ runId: 'test-run', tasks, integrations: [], steps: [] }).filter((c) => c.step === 'integrate');
    assert.deepStrictEqual(ints.map((c) => [c.task_id, c.task_ids, c.review_id, c.trigger.id]), [[a.work.id, [a.work.id], review.id, a.work.id], [b.work.id, [b.work.id], review.id, b.work.id]]);
    assert.strictEqual(new Set(ints.map((c) => `${c.trigger.table}|${c.trigger.id}|${c.trigger.seq}`)).size, 2, 'two distinct claim keys');
  } finally { await e.close(); }
});

test('several works whose plans name one reviewer worker: one review task each, taken by that reviewer in turn, and each work\'s review holds on its own', async () => {
  const e = await env('multi-same-reviewer');
  try {
    const a = await workDone(e, PLAN, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, PLAN, { builder: 'builder-2', label: 'b' });
    await e.worker('rv');
    const x = e.exec();
    const first = await x.tick();
    assert.deepStrictEqual(first.steps.map((s) => [s.step, s.task_id, s.outcome]), [['review', a.work.id, 'done'], ['review', b.work.id, 'skipped']], 'the second review waits for the reviewer, who is busy with the first');
    assert.match(stepRows(e)[1].error, /^E_NOT_NOW: waiting for reviewer rv, busy with task/, 'a recorded wait, not an exception');
    const r1 = reviewsOf(e, a.work.id)[0].id;
    const w = await e.worker('rv');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', r1)[0];
    await w.lease.release({ lease_id: lease.id, reason: 'done', result: HOLDS });
    await e.h.task.evaluate({ task_id: r1, worktree: e.dir, trigger: 'release' });
    const second = await x.tick();
    assert.deepStrictEqual(second.steps.map((s) => [s.step, s.task_id]).filter((s) => s[0] === 'review'), [['review', b.work.id]], 'the reviewer is free: the second work\'s review is taken');
    assert.strictEqual(reviewsOf(e, a.work.id).length, 1);
    assert.strictEqual(reviewsOf(e, b.work.id).length, 1);
    assert.notStrictEqual(reviewsOf(e, a.work.id)[0].id, reviewsOf(e, b.work.id)[0].id, 'a review task per work, not one shared');
  } finally { await e.close(); }
});
