'use strict';
require('../helpers/tmp.cjs');
// policy-busy-wait.test.cjs — a plan step that names a worker who is only busy with another task waits (its claim is reopened and retaken once the
// worker is free, as a build waits for a slot); a stopped, dead or gone worker is still an exception (E8). The wait is a fact on the step's row, is not
// claimed again on every pass, and ends in one exception, the orchestrator's wake, after a bound. The REAL core, the step run by the real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { env, workDone, stepRows, reviewsOf, wakesOf, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

// `rv` holds a lease on another task, so it is busy.
async function busyReviewer(e) {
  await e.worker('rv');
  const other = await e.orch.task.create({ spec: 'other work', acceptance: PASS });
  const a = await e.orch.task.assign({ task_id: other.id, worker_id: 'rv' });
  return { other, lease: a.new_lease };
}

test('review to a named reviewer busy with another task waits: a fact on the step, nothing made, no new claim on the next pass, done once it is free', async () => {
  const e = await env('busy-review');
  try {
    const { work } = await workDone(e, { review: { worker: 'rv' }, ...REST });
    const { other, lease } = await busyReviewer(e);
    const x = e.exec();
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'skipped']]);
    const [row] = stepRows(e);
    assert.match(row.error, new RegExp(`^E_NOT_NOW: waiting for reviewer rv, busy with task ${other.id} \\(since \\d+\\); the claim is reopened`));
    assert.strictEqual(reviewsOf(e, work.id).length, 0, 'no review task was made for a reviewer that cannot take it yet');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'a wait is not an exception: no wake');
    const before = stepRows(e).map((s) => [s.seq, s.at, s.error]);
    assert.deepStrictEqual((await x.tick()).steps, [], 'the next pass does not claim it again');
    assert.deepStrictEqual(stepRows(e).map((s) => [s.seq, s.at, s.error]), before, 'and the row is as it was');
    // The reviewer frees: the step is taken, on the same row.
    const c = await e.worker('rv');
    await c.lease.release({ lease_id: lease.id, reason: 'done' });
    const again = await x.tick();
    assert.deepStrictEqual(again.steps.map((s) => [s.step, s.outcome]), [['review', 'done']]);
    assert.strictEqual(reviewsOf(e, work.id).length, 1);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'review').length, 1, 'one row for the whole wait');
  } finally { await e.close(); }
});

test('past the bound the wait is one exception, the orchestrator\'s wake; a reviewer that is stopped or dead is one at once', async () => {
  const e = await env('busy-bound');
  try {
    await workDone(e, { review: { worker: 'rv' }, ...REST });
    const { other } = await busyReviewer(e);
    const x = e.exec();
    await x.tick();
    const store = e.orch.owner.engine.store;
    const old = Date.now() - STEPS.WAIT_BUSY_MAX_MS - 60000;
    store.p("UPDATE policy_step SET error = replace(error, substr(error, instr(error, '(since ') + 7, 13), ?) WHERE outcome = 'skipped'").run(String(old));
    assert.match(stepRows(e)[0].error, new RegExp(`since ${old}\\)`));
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'exception']]);
    assert.match(stepRows(e)[0].error, new RegExp(`reviewer rv is still busy with task ${other.id} after 60 minutes of waiting; the plan stops waiting`));
    assert.strictEqual((await wakesOf(e)).filter((w) => w.exception === 'E8').length, 1, 'one wake');
    assert.deepStrictEqual((await x.tick()).steps, [], 'and it is not taken again');
  } finally { await e.close(); }
  const d = await env('busy-dead');
  try {
    await workDone(d, { review: { worker: 'rv' }, ...REST });
    await d.worker('rv');
    d.orch.owner.engine.store.p("UPDATE worker SET state = 'dead' WHERE id = 'rv'").run();
    const out = await d.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'exception']]);
    assert.match(stepRows(d)[0].error, /reviewer rv is dead/);
  } finally { await d.close(); }
});

test('a named builder busy with another task waits too, for a build', async () => {
  const e = await env('busy-build');
  try {
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' } } });
    await e.worker('b1');
    const other = await e.orch.task.create({ spec: 'other', acceptance: PASS });
    await e.orch.task.assign({ task_id: other.id, worker_id: 'b1' });
    const x = e.exec();
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', t.id, 'skipped']]);
    assert.match(stepRows(e)[0].error, /waiting for builder b1, busy with task/);
    assert.deepStrictEqual((await x.tick()).steps, []);
  } finally { await e.close(); }
});
