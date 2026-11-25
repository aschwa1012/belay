'use strict';
require('../helpers/tmp.cjs');
// After a failed fix or fix_checks step a plan amend lifts the halt and the step is NOT taken again (its claim is keyed by the review or integration row, which an
// amend does not write). So no text an orchestrator reads there offers the amend: the wake, the stall wake and task_list's line name the exits that work, and each
// one is done here against the real core, executor and watcher.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');

const test = guarded(nodeTest);
const later = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
const restart = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir, stopped_by: null });
const liveE8 = (e, root) => e.watcher.active().some((x) => x.exception === 'E8' && x.task_id === root && !x.lifted);
async function blocked(e, id) {
  const run = (await e.h.run.get({})).run;
  const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
  const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run });
  return f.blocked.get(id) || null;
}
const stallLift = (e) => SQ.haltedOf(e.watcher.snapshot(), [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }], new Map()).map((h) => h.lift);
const FIX_WORDS = 'lifted by fix_from_review with worker_id';
const REPAIR_WORDS = 'lifted by task_create repairs, then task_assign';

// Why the words name no review there: one that holds lifts the halt and moves nothing.
test('a review that holds after a failed fix step lifts the halt and fixes nothing: the work stays refuted, with no fix and no merge', async () => {
  const e = await M.env({ label: 'fix-review-holds' });
  try {
    const c = await C.SEEDS['E8/done'].run(e);
    await e.poll(); await later();
    await M.reviewed(e, await M.rowOf(e, c.root), 'again', 'holds');
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.equal(liveE8(e, c.root), false);
    const r = await M.rowOf(e, c.root);
    assert.equal(r.review.state, 'refuted');
    assert.equal(M.fixesOf(e, c.root).length, 0);
    assert.deepEqual(M.stepsOf(e).map((s) => `${s.step} ${s.outcome}`), ['fix exception']);
  } finally { await e.close(); }
});

test('a failed fix step: the wake, the stall words and task_list name fix_from_review with worker_id, never the plan amend, and that exit works', async () => {
  const e = await M.env({ label: 'fix-exit' });
  try {
    const c = await C.SEEDS['E8/done'].run(e);
    const [w] = (await e.poll()).filter((x) => x.exception === 'E8');
    assert.ok(w.text.includes(`Step fix failed: stopped by an unrecorded stopper; ${FIX_WORDS}`), w.text);
    assert.doesNotMatch(w.text, /plan amend|worker_restart|task_assign|a review/);
    assert.deepEqual(stallLift(e), [FIX_WORDS]);
    const b = await blocked(e, c.root);
    assert.equal(b.code, 'halted');
    assert.ok(b.text.includes(FIX_WORDS), b.text);
    assert.doesNotMatch(b.text, /plan amend/);
    const builder = (await M.rowOf(e, c.root)).handoff.by;
    await later(); await restart(e, builder);
    const fix = await e.orch.task.fixFromReview({ review_id: c.review, worker_id: builder });
    await e.poll();
    assert.equal(M.leaseOf(e, fix.id).holder, builder, 'the fix is made and assigned');
    assert.equal(liveE8(e, c.root), false, 'and the halt is lifted');
  } finally { await e.close(); }
});

test('a plan amend after a failed fix step lifts the halt and retakes nothing; task_list then says no fix is coming and names the act that makes one', async () => {
  const e = await M.env({ label: 'fix-amend' });
  try {
    const c = await C.SEEDS['E8/done'].run(e);
    await e.poll();
    const builder = (await M.rowOf(e, c.root)).handoff.by;
    await later(); await restart(e, builder);
    await e.orch.task.create({ id: c.root, amend: true, policy: M.PLAN });
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.equal(liveE8(e, c.root), false, 'the amend lifts the halt');
    assert.deepEqual(M.stepsOf(e).map((s) => `${s.step} ${s.outcome}`), ['fix exception'], 'the fix step is not taken again');
    assert.equal(M.fixesOf(e, c.root).length, 0);
    const b = await blocked(e, c.root);
    assert.equal(b.code, 'review_not_holding');
    assert.match(b.text, /no fix is coming \(the plan's fix step for this review already ended and is not taken again\): fix_from_review with a live worker_id makes one and assigns it/);
    assert.doesNotMatch(b.text, /its builder fixes it first/);
    const fix = await e.orch.task.fixFromReview({ review_id: c.review, worker_id: builder });
    assert.equal(M.leaseOf(e, fix.id).holder, builder);
    assert.equal(await blocked(e, c.root).then((x) => x && /no fix is coming/.test(x.text)), false, 'with a fix at work the line no longer says none is coming');
  } finally { await e.close(); }
});

test('a failed fix_checks step: the words name a repair task made and assigned by hand, never the plan amend, and that exit works', async () => {
  const e = await M.env({ label: 'fc-exit' });
  try {
    const c = await C.SEEDS['E8/done-merged'].run(e);
    const [w] = (await e.poll()).filter((x) => x.exception === 'E8');
    assert.ok(w.text.includes(`stopped by orchestrator; ${REPAIR_WORDS}`), w.text);
    assert.doesNotMatch(w.text, /plan amend|worker_restart|a review/);
    assert.deepEqual(stallLift(e), [REPAIR_WORDS]);
    await later(); await restart(e, 'build-b');
    const fix = await e.orch.task.create({ spec: 'repair the red merged head', acceptance: M.PASS, repairs: c.root, depends_on: [c.root] });
    await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
    await e.poll();
    assert.equal(M.leaseOf(e, fix.id).holder, 'build-b');
    assert.equal(liveE8(e, c.root), false, 'the repair task lifts the halt');
  } finally { await e.close(); }
});

// The step's own row (the digest line, task_list's claimed-step line, the step log) carries the same exit: on done work the core refuses a task_assign of the work.
for (const [seed, words] of [['E8/done', FIX_WORDS], ['E8/done-merged', REPAIR_WORDS], ['E8/open', 'task_assign the task (worker_restart first to keep this worker)']]) test(`${seed}: the failed step's row names the exit that works in the task's state`, async () => {
  const e = await M.env({ label: `row-${seed.replace('/', '-')}` });
  try {
    const c = await C.SEEDS[seed].run(e);
    const row = M.stepsOf(e).find((s) => s.outcome === 'exception');
    assert.ok(row.error.includes(`; ${words}; belay does not undo that`), row.error);
    const done = (await M.rowOf(e, c.root)).state === 'done';
    assert.equal(/task_assign the task/.test(row.error), !done);
    if (done) { await e.worker('rx'); await assert.rejects(e.orch.task.assign({ task_id: c.root, worker_id: 'rx' }), (x) => { assert.equal(x.code, 'E_TASK_DONE', x.message); return true; }); }
  } finally { await e.close(); }
});

test('the lift words stay whole inside the cap with task ids of 36, 64 and 100 characters, whoever stopped the worker', () => {
  const PW = require('../../src/run/policy-wakes.cjs'), EX = require('../../src/run/explain.cjs'), WF = require('../../src/run/wake-fit.cjs');
  for (const id of ['a'.repeat(36), 'a'.repeat(64), 'a'.repeat(100)]) for (const cause of ['stopped by orchestrator', 'stopped by an unrecorded stopper', "killed by an operator's command"]) for (const step of ['fix', 'fix_checks']) {
    const lift = EX.phrase({ kind: 'E8', step, state: 'done', via: null, fixable: true, merged: step === 'fix_checks' });
    const w = PW.wakeOf({ exception: 'E8', task_id: id, trigger: { table: 'task', id: `${id}-review`, seq: 6 }, field: step, seq: 1, key: 'k', detail: { step, error: `builder bx ${cause}; task_assign the task (worker_restart first to keep this worker); belay does not undo that`, lift } });
    assert.ok(w.text.toLowerCase().includes(lift) && w.text.includes(id), `${id.length} ${cause} ${step}: ${w.text}`);
    assert.ok(Buffer.byteLength(w.text) <= WF.CAP, w.text);
  }
});

test('the lift words of each step', () => {
  const PW = require('../../src/run/policy-wakes.cjs'), EX = require('../../src/run/explain.cjs'), WF = require('../../src/run/wake-fit.cjs');
  const id = 'a'.repeat(64);
  for (const [step, h] of [['fix', { fixable: true, merged: false }], ['fix_checks', { merged: true }]]) {
    const lift = EX.phrase({ kind: 'E8', step, state: 'done', via: null, ...h });
    assert.equal(lift, step === 'fix' ? FIX_WORDS : REPAIR_WORDS);
    const w = PW.wakeOf({ exception: 'E8', task_id: id, trigger: { table: 'task', id: `${id}-review`, seq: 6 }, field: step, seq: 1, key: 'k', detail: { step, error: 'builder bx stopped by an unrecorded stopper; task_assign the task (worker_restart first to keep this worker); belay does not undo that', lift } });
    assert.ok(w.text.toLowerCase().includes(lift) && w.text.includes(id), w.text);
    assert.ok(Buffer.byteLength(w.text) <= WF.CAP, w.text);
  }
});

test('a plan amend after a failed fix_checks step retakes nothing', async () => {
  const e = await M.env({ label: 'fc-amend' });
  try {
    const c = await C.SEEDS['E8/done-merged'].run(e);
    await e.poll(); await later(); await restart(e, 'build-b');
    await e.orch.task.create({ id: c.root, amend: true, policy: M.PLAN });
    const x = e.exec({ dataDir: `${e.dir}/data`, restartWorker: async () => {} });
    for (let i = 0; i < 3; i++) await x.tick();
    assert.deepEqual(M.stepsOf(e).filter((s) => s.step === 'fix_checks').map((s) => s.outcome), ['exception']);
    assert.equal(M.fixesOf(e, c.root).length, 0);
  } finally { await e.close(); }
});
