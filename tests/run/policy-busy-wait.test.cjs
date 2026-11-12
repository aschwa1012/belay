'use strict';
require('../helpers/tmp.cjs');
// policy-busy-wait.test.cjs — a plan step that names a worker who is only busy with another task waits (its claim is reopened and retaken once the
// worker is free, as a build waits for a slot); a stopped, dead or gone worker is still an exception (E8). The wait is a fact on the step's row, is not
// claimed again on every pass, and ends in one exception only when the worker is dead or stopped. The REAL core, the step run by the real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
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
    assert.match(row.error, new RegExp(`^E_NOT_NOW: waiting for reviewer rv, busy with task ${other.id}, waiting since \\d+; the claim is reopened`));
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

test('the wait has no bound and survives a silence and a pause (taken after the resume); a reviewer that is dead is one exception at once', async () => {
  const e = await env('busy-bound');
  try {
    await workDone(e, { review: { worker: 'rv' }, ...REST });
    const { other } = await busyReviewer(e);
    const x = e.exec();
    await x.tick();
    const store = e.orch.owner.engine.store;
    const old = Date.now() - 2 * 24 * 60 * 60 * 1000; // two days of waiting
    store.p("UPDATE policy_step SET error = replace(error, substr(error, instr(error, 'waiting since ') + 14, 13), ?) WHERE outcome = 'skipped'").run(String(old));
    assert.match(stepRows(e)[0].error, new RegExp(`waiting since ${old};`));
    const before = JSON.stringify(stepRows(e));
    assert.deepStrictEqual((await x.tick()).steps, [], 'still queued after two days: no bound');
    assert.strictEqual(JSON.stringify(stepRows(e)), before, 'and the row is as it was');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'no wake for a wait');
    // The reviewer goes silent (silent-worker.cjs marks its row): the wait stands, with no exception and no halt; the silent restart and its wake are the only voice.
    store.p("UPDATE worker SET state = 'running', silent_since = ? WHERE id = 'rv'").run(Date.now() - 400000);
    assert.deepStrictEqual((await x.tick()).steps, [], 'silent: still queued');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'and no wake');
    // The operator pauses it: the row is rewritten once, saying so, and the wait stands.
    store.p("UPDATE worker SET state = 'paused', paused_by = 'operator', paused_at = ?, silent_since = NULL WHERE id = 'rv'").run(Date.now());
    assert.deepStrictEqual((await x.tick()).steps.map((s) => s.outcome), ['skipped'], 'paused: the same wait row is rewritten once');
    assert.deepStrictEqual((await x.tick()).steps, [], 'and not again');
    assert.match(stepRows(e)[0].error, new RegExp(`^E_NOT_NOW: waiting for reviewer rv, busy with task ${other.id} \\(paused by operator\\), waiting since ${old};`));
    assert.strictEqual(stepRows(e).length, 1, 'one row for the whole wait');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'no wake for a pause');
    // The resume, with its task handed back: the step is taken.
    const c = await e.worker('rv');
    store.p("UPDATE worker SET state = 'idle', paused_by = NULL, paused_at = NULL WHERE id = 'rv'").run();
    await c.lease.release({ lease_id: other.lease_id || e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', other.id)[0].id, reason: 'done' });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['review', 'done']], 'taken after the resume');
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
