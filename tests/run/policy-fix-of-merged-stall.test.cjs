'use strict';
require('../helpers/tmp.cjs');
// A held fix of merged work whose retry merge finishes without the fix landing (the core answered with an existing merge, or an entry that does not cover the fix):
// the integrate claim has ended and the fix still reads unmerged, so the plan will not take the step again. The orchestrator must be told (an exception that halts
// the work), never left to silence: the run is not done and nothing wakes it. REAL core, REAL plan executor; the merge call is the fault, injected at the seam.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const DS = require('../../src/run/done-summary.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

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

// Merged work X, refuted by a second review, its plan-made fix F done and held: the integrate step of [X, F] is the next thing due.
async function scene(label) {
  const e = await env(label);
  const { work: X } = await workDone(e, PLAN);
  await e.worker('rv'); await e.worker('rv2');
  const fault = { stub: null }; // the merge call of a step's own view of the core, replaced while a test sets it
  const faulty = Object.create(e.h, { policyAs: { value: (seq) => { const v = e.h.policyAs(seq); return Object.create(v, { integration: { value: Object.create(v.integration, { merge: { value: (a) => (fault.stub ? fault.stub(a) : v.integration.merge(a)) } }) } }); } } });
  const x = e.exec({}, faulty);
  const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
  await judge(e, R1, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv');
  assert.ok(names(await x.tick()).includes('integrate:done'));
  const R2 = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } });
  await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv2' });
  await judge(e, R2.id, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv2');
  await x.tick();
  const F = (await snap(e)).tasks.find((t) => t.repairs === X.id);
  write(F.worktree.path, 'fix2.txt', 'f\n'); commit(F.worktree.path, 'fix');
  await (await e.worker(F.lease.holder)).lease.release({ lease_id: F.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
  await x.tick();
  const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F.id));
  await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
  return { e, X, F, x, fault };
}

test('SF1 and SF2: a retry merge that finishes without the fix landing wakes the orchestrator, never silence', async () => {
  const { e, X, F, x, fault } = await scene('fm-stall');
  try {
    const before = await snap(e);
    const existing = before.integrations.filter((i) => i.run_id === RUN && i.into_branch === `belay/integrate/${RUN}`).sort((a, b) => Number(b.seq) - Number(a.seq))[0];
    fault.stub = async () => ({ id: existing.id, existing: true, state: 'merged', passed: true }); // the core answers the retry with the merge that already exists: no new row, the fix does not land
    const out = names(await x.tick());
    assert.ok(out.some((n) => n.startsWith('integrate:')), `the plan takes the integrate step: ${out}`);
    const s = await snap(e);
    assert.notStrictEqual(s.tasks.find((t) => t.id === F.id).integration.state, 'merged', 'the fix did not land');
    assert.deepStrictEqual(names(await x.tick()).filter((n) => n.startsWith('integrate:')), [], 'the plan does not take the claimed step again');
    const ex = PW.derive(await snap(e));
    const told = ex.filter((w) => w.exception === 'E8' && w.task_id === X.id);
    assert.strictEqual(told.length, 1, `one E8 names the work (derived: ${JSON.stringify(ex.map((w) => [w.exception, w.field]))}, due ${JSON.stringify(due(await snap(e)).map((d) => d.step))})`);
    const text = PW.textOf(told[0]);
    assert.ok(/merge it by hand\. Halted\.$/.test(text), 'the remedy survives the cut: ' + text);
    const row = (await e.h.policy.list({})).rows.find((r) => r.step === 'integrate' && r.outcome === 'exception');
    assert.ok(row && row.error.includes(F.id) && /merge it by hand/.test(row.error), JSON.stringify(row));
    assert.ok(Buffer.byteLength(text) <= 221, ` bytes`);
    assert.strictEqual(doneOf(await snap(e), ex), null, 'the run is not done: the fix is not on the branch');
    // The summary does not say the work merged via a fix that did not land.
    const s2 = await snap(e);
    const sum = DS.summaryOf({ runId: RUN, all: s2.tasks, byId: new Map(s2.tasks.map((t) => [t.id, t])), tasks: s2.tasks.filter((t) => t.run_id === RUN && t.state !== 'cancelled'), integrates: true });
    assert.strictEqual(sum.merged.via_fix, 0, 'not merged via a fix that is not on the branch');
    assert.deepStrictEqual(sum.not_merged.map((n) => n.id), [F.id]);
  } finally { await e.close(); }
});

test('SF3: a later held review of the work alone, which does not list the fix, does not drop the fix: the plan still merges it', async () => {
  const { e, X, F, x } = await scene('fm-r5');
  try {
    const R5 = await e.orch.task.create({ spec: 'third opinion on the work', depends_on: [X.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: R5.id, worker_id: 'rv2' });
    await judge(e, R5.id, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv2');
    const s = await snap(e);
    assert.strictEqual(s.tasks.find((t) => t.id === X.id).review.review_id, R5.id, 'R5 decides the work now, and does not list the fix');
    assert.ok(names(await x.tick()).includes('integrate:done'), 'the held fix is still merged');
    assert.strictEqual((await snap(e)).tasks.find((t) => t.id === F.id).integration.state, 'merged');
  } finally { await e.close(); }
});