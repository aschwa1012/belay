'use strict';
require('../helpers/tmp.cjs');
// stall-review-wait.test.cjs — a review queued behind a shared or named reviewer that is alive and busy with another review is a wait on that reviewer
// (review-wait.cjs), as a build queued behind a busy builder is. It is not "nobody assigned", not a task no step is due for, and never a stall wake while
// that reviewer's stream moves; once it goes silent past its bound the wake names the reviewer, once. A wake never names a task that is done or cancelled.
// Rows are shaped as the run manager and the plan write them (a reviewer holding review A, review B's step skipped E_NOT_NOW with the busy wait text);
// the clock is injected, no sleeps.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const GF = require('../../src/run/gate-facts.cjs');

const RUN = 'run-r';
const T0 = 1000000;
const SILENT = 300000;
const PLAN = { build: { worker: 'bX' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acted_by: null, trigger: null, written_at: 50, ...over });
const work = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bX', at: 1 }, results: rel(2), ...over });
const held = { holder: 'rv', holder_role: 'worker', released_at: null, expired: false, expires_at: T0 + 1e9 };
const WAIT = `E_NOT_NOW: waiting for reviewer rv, busy with task RA, waiting since ${T0}; the claim is reopened and the step retaken once it is free`;
const waitRow = { seq: 1, run_id: RUN, step: 'review', task_id: 'B', outcome: 'skipped', error: WAIT, trigger_table: 'task', trigger_id: 'B', trigger_seq: 12, policy_rev: 1, at: 90, finished_at: 100, worker_id: null, row_ref: null, retake_of: null };
// Review A is the reviewer's, leased and assigned; work B is done and its review waits. `made`: B's review is a task the orchestrator made with a review step of its own (queued, nobody holds it).
const tasks = (made, over = {}) => [
  work('A', { review: { state: null, review_id: 'RA' } }),
  T('RA', { state: 'assigned', acceptance: { verdict: true }, depends_on: ['A'], lease: held, seq: 11 }),
  work('B', { seq: 12 }),
  ...(made ? [T('RB', { acceptance: { verdict: true }, depends_on: ['B'], seq: 13, policy: { review: { worker: 'rv' } }, ...over })] : []),
];
const snapOf = (made, ts = tasks(made)) => ({ runId: RUN, tasks: ts, integrations: [], steps: [{ ...waitRow, ...(made ? { task_id: 'RB', trigger_id: 'RB', trigger_seq: 13 } : {}) }], failures: [], rounds: { caps: { max: 1, hard: null } }, run: { silent_after_ms: SILENT }, now: T0 });
const reviewer = (at) => ({ id: 'rv', run_id: RUN, state: 'running', turns: 1, mid_turn: 1, pid: process.pid, pid_alive: true, last_event_at: at, written_at: at });
const clock = () => { const c = { t: T0 + 1000, now: () => c.t }; return c; };

for (const made of [false, true]) {
  const label = made ? 'a made review queued behind the reviewer' : 'a plan review step waiting for the reviewer';
  test(`${label}: no stall wake over 60 minutes of the reviewer moving, then one wake naming the reviewer once it goes silent`, () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false }), seen = new Map(), snap = snapOf(made);
    const early = [];
    for (let i = 0; i < 900; i++) { early.push(...w.poll(seen, snap, [reviewer(c.t - 1000)])); c.t += 4000; } // 60 minutes, its stream fresh at every poll
    assert.deepEqual(early.map((x) => x.text), [], 'no wake while the reviewer moves');
    const stopAt = c.t - 4000, late = [];
    for (let i = 0; i < 450; i++) { late.push(...w.poll(seen, snap, [reviewer(stopAt)])); c.t += 4000; } // then nothing, for 30 minutes
    assert.equal(late.length, 1, `one wake: ${JSON.stringify(late.map((x) => x.text))}`);
    assert.match(late[0].text, /review (B|RB) \(rv busy with RA\)/, 'it names the reviewer and what it is busy with');
    assert.doesNotMatch(late[0].text, /nobody assigned/, 'the queued review is not an unassigned task');
    assert.ok(!late[0].task_ids.includes('RB') || made, 'ids');
  });

  test(`${label}: the due step is a wait on its reviewer, and task_list says so`, () => {
    const snap = snapOf(made);
    const step = due({ ...snap }).find((d) => d.step === 'review');
    assert.ok(step, 'the review step is still due: it runs and is retaken');
    assert.deepEqual(step.waits, { role: 'reviewer', worker: 'rv', task: 'RA' });
    const blocked = GF.blockedBy({ ...snap, maxBuilds: 10, workers: [reviewer(T0)] });
    const b = blocked.get(made ? 'RB' : 'B');
    assert.equal(b && b.code, 'waiting_reviewer', JSON.stringify(b));
    assert.match(b.text, /waiting for reviewer rv, busy with task RA/);
  });

  test(`${label}: the idle close names nobody for it while the reviewer holds the other review`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const wake = await w.atClose(snapOf(made), [reviewer(c.t - 1000)]);
    assert.ok(!wake || !/RB|nobody assigned/.test(wake.text), JSON.stringify(wake && wake.text));
  });
}

test('a wake built while a task it would name turns done leaves that task out', async () => {
  const c = clock();
  const open = [T('X', { seq: 20 }), T('Y', { seq: 21 }), T('Z', { state: 'done' })]; // two open tasks nobody is assigned
  const snap = { runId: RUN, tasks: open, integrations: [], steps: [], failures: [], rounds: { caps: { max: 1, hard: null } }, now: T0 };
  const core = { task: { list: async () => ({ tasks: open.map((t) => (t.id === 'Y' ? { ...t, state: 'done', seq: 30 } : t)) }) } };
  const w = createStallWatcher({ core, runId: RUN, now: c.now, reminders: false, planned: () => true });
  const wake = await w.atClose(snap, [reviewer(c.t - 1000)]);
  assert.ok(wake, 'X is still open and named');
  assert.deepEqual(wake.task_ids.filter((id) => id === 'X' || id === 'Y'), ['X']);
  assert.doesNotMatch(wake.text, /\bY\b/);
  const gone = { task: { list: async () => ({ tasks: open.map((t) => (t.id === 'X' || t.id === 'Y' ? { ...t, state: 'cancelled', seq: 31 } : t)) }) } };
  const none = await createStallWatcher({ core: gone, runId: RUN, now: c.now, reminders: false, planned: () => true }).atClose(snap, []);
  assert.equal(none, null, 'nothing open is left to name: the run closes');
});

for (const made of [false, true]) {
  test(`${made ? 'a made review' : 'a plan review step'} behind a reviewer gone silent, before any wait row was written: the wake names the reviewer and says the step is due and not taken (it waits on belay)`, () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false }), seen = new Map();
    const snap = { ...snapOf(made), steps: [] }; // the step is due and has not yet been taken: no E_NOT_NOW row
    const stopAt = c.t, wakes = [];
    for (let i = 0; i < 300; i++) { wakes.push(...w.poll(seen, snap, [reviewer(stopAt)])); c.t += 4000; } // 20 minutes of silence
    assert.equal(wakes.length, 1, JSON.stringify(wakes.map((x) => x.text)));
    assert.match(wakes[0].text, /rv/, 'it names the reviewer');
    assert.match(wakes[0].text, /1 step due, not taken \(waits on belay\): review R?B/, 'a step due with no wait row is belay\'s to take: it is said');
  });

  test(`${made ? 'a made review' : 'a plan review step'} before any wait row was written: the idle close names the review and records it as left open`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const snap = { ...snapOf(made), steps: [] };
    const quiet = [reviewer(c.t - 2 * SILENT)]; // the real close is reached only with no worker mid-turn: the reviewer has gone silent
    const wake = await w.atClose(snap, quiet);
    assert.ok(wake && new RegExp(made ? '\\bRB\\b' : 'step due, not taken \\(waits on belay\\): review B').test(wake.text), JSON.stringify(wake && wake.text));
    assert.equal(await w.atClose(snap, quiet), null, 'told once, then the close goes ahead');
    assert.ok(w.record().closed_open.some((id) => id === (made ? 'RB' : 'B')), JSON.stringify(w.record().closed_open));
  });

  test(`${made ? 'a made review' : 'a plan review step'} with its wait row written: no step is due and untaken, and the close does not name the review`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const wake = await w.atClose(snapOf(made), [reviewer(c.t - 1000)]);
    assert.ok(!wake || !/waits on belay|nobody assigned|\bRB\b/.test(wake.text), JSON.stringify(wake && wake.text));
    assert.ok(!(w.record().closed_open || []).includes(made ? 'RB' : 'B'), JSON.stringify(w.record().closed_open));
  });
}
