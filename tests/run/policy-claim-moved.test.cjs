'use strict';
require('../helpers/tmp.cjs');
// policy-claim-moved.test.cjs — a skipped claim (E_NOT_NOW, E_PAUSED) is reopened by the next claim of its trigger, but not once its trigger is a version of a
// row that has since been written again: nothing is due on that version again, and policy.list says so (`final`) so the step-log reader holds it no more.
// A trigger that is no version of the row it names (a step on one work of a multi-task review is keyed by the work's id and the REVIEW's seq) is never final.
// Real core, the executor for the multi-task cases.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { createStepLog } = require('../../src/run/step-log.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, workDone, PASS, REST, tasksNow, stepRows } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { worker: 'b1' }, ...REST };
const MPLAN = { review: { worker: 'rv' }, ...REST };

async function skipped(e, task, why = 'E_NOT_NOW: not now') {
  const trigger = { table: 'task', id: task.id, seq: (await e.h.task.list({})).tasks.find((t) => t.id === task.id).seq };
  const { row } = await e.h.policy.claim({ step: 'build', trigger, task_id: task.id });
  await e.h.policy.finish({ seq: row.seq, outcome: 'skipped', error: why });
  return { trigger, seq: row.seq };
}

test('a skipped claim is reopened by the next claim of its trigger while the task is at that version', async () => {
  const e = await env('claim-moved-control');
  try {
    const t = await e.orch.task.create({ spec: 'a', acceptance: PASS, policy: PLAN });
    const s = await skipped(e, t);
    assert.strictEqual((await e.h.policy.list({})).rows[0].final, false);
    const again = await e.h.policy.claim({ step: 'build', trigger: s.trigger, task_id: t.id });
    assert.strictEqual(again.row.seq, s.seq);
    assert.strictEqual(again.row.outcome, 'started', 'reopened');
  } finally { await e.close(); }
});

test('a claim of a version the task is past does not reopen the skipped claim; policy.list marks it final and the reader holds it no more', async () => {
  const e = await env('claim-moved');
  try {
    const t = await e.orch.task.create({ spec: 'a', acceptance: PASS, policy: PLAN });
    const s = await skipped(e, t, 'E_PAUSED: paused');
    const log = createStepLog((a) => e.h.policy.list(a));
    assert.strictEqual((await log.read())[0].outcome, 'skipped');
    await e.orch.task.create({ id: t.id, amend: true, policy: PLAN }); // the task moves on to a later version
    const stale = await e.h.policy.claim({ step: 'build', trigger: s.trigger, task_id: t.id }); // a pass that still held the old version claims it
    assert.strictEqual(stale.existing, true);
    assert.strictEqual(stale.row.outcome, 'skipped', 'not reopened');
    assert.strictEqual(e.raw('SELECT outcome FROM policy_step WHERE seq = ?', s.seq)[0].outcome, 'skipped');
    assert.strictEqual((await log.read())[0].final, true);
    const calls = [];
    const spy = createStepLog((a) => { calls.push(a); return e.h.policy.list(a); });
    await spy.read(); await spy.read(); calls.length = 0; await spy.read();
    assert.deepStrictEqual(calls.filter((c) => c.seqs), [], 'a final row is not read again by seq');
  } finally { await e.close(); }
});

// Two works under a review over both, held by the real core.
async function twoWorks(e, verdict) {
  const a = await workDone(e, MPLAN, { builder: 'builder-1', label: 'a' });
  const b = await workDone(e, MPLAN, { builder: 'builder-2', label: 'b' });
  const r = await e.orch.task.create({ spec: 'review a and b', depends_on: [a.work.id, b.work.id], acceptance: { verdict: true } });
  const w = await e.worker('rv');
  const asg = await e.orch.task.assign({ task_id: r.id, worker_id: 'rv' });
  await w.lease.release({ lease_id: asg.new_lease.id, reason: 'done', result: verdict });
  await e.h.task.evaluate({ task_id: r.id, worktree: e.dir, trigger: 'release' });
  return { a, b, review: r };
}
const candidate = async (e, step, taskId) => due({ runId: 'test-run', tasks: await tasksNow(e), integrations: [], steps: [] }).find((c) => c.step === step && c.task_id === taskId);

test('multi-task review: an integrate skipped as paused is reopened and merged after the work is amended', async () => {
  const e = await env('claim-moved-multi-integrate');
  try {
    const { a } = await twoWorks(e, { verdict: 'holds', summary: 'ok', findings: [] });
    const cand = await candidate(e, 'integrate', a.work.id);
    assert.ok(cand && cand.trigger.id === a.work.id, 'the trigger is the work\'s id at the review\'s seq');
    const { row } = await e.h.policy.claim({ step: 'integrate', trigger: cand.trigger, task_id: a.work.id });
    await e.h.policy.finish({ seq: row.seq, outcome: 'skipped', error: 'E_PAUSED: the run was paused after the step was claimed; the claim is reopened and the step retaken after the resume' });
    await e.orch.task.create({ id: a.work.id, amend: true, policy: MPLAN }); // the work is written after the review: its seq passes the review's
    assert.ok((await tasksNow(e)).find((t) => t.id === a.work.id).seq > cand.trigger.seq);
    assert.strictEqual((await e.h.policy.list({})).rows.find((r) => r.seq === row.seq).final, false, 'the trigger is no version of the work: never final');
    const out = await e.exec().tick();
    assert.ok(out.steps.some((s) => s.step === 'integrate' && s.task_id === a.work.id && s.outcome === 'done'), JSON.stringify(stepRows(e).map((s) => [s.step, s.outcome, s.error])));
    assert.strictEqual(stepRows(e).find((s) => s.seq === row.seq).outcome, 'done', 'the same claim row was reopened and finished');
  } finally { await e.close(); }
});

test('multi-task review: a fix queued behind a busy builder while its work is rewritten is still taken', async () => {
  const e = await env('claim-moved-multi-fix');
  try {
    const { a } = await twoWorks(e, { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] });
    const cand = await candidate(e, 'fix', a.work.id);
    assert.ok(cand, 'a fix is due for the work');
    const { row } = await e.h.policy.claim({ step: 'fix', trigger: cand.trigger, task_id: a.work.id, worker_id: 'builder-1' });
    await e.h.policy.finish({ seq: row.seq, outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder-1, which is busy with another task (since 1)' });
    await e.orch.task.create({ id: a.work.id, amend: true, policy: MPLAN });
    const out = await e.exec().tick();
    assert.ok(out.steps.some((s) => s.step === 'fix' && s.task_id === a.work.id && s.outcome === 'done'), JSON.stringify(stepRows(e).map((s) => [s.step, s.outcome, s.error])));
  } finally { await e.close(); }
});
