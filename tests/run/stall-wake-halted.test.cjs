'use strict';
require('../helpers/tmp.cjs');
// stall-wake-halted.test.cjs — a halted task must not hide a stall (stall-quiet.cjs haltedOf, stall-wake.cjs timed). The incident: a planned task halted by an
// escalation in a hand-back, its one wake gone, then done (so re-assign, cancel, an acceptance amend and evaluate are all refused; only a plan amend lifts the halt),
// and the run sat with no wake: the time check leaves halted work out. It now names the halt beside what it owed. Through the injected clock, no sleep. The first
// tests use a real core and the real derive; the rest are rows.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');

const test = guarded(nodeTest);
const THRESHOLD = 120000;
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const worker = (id, over = {}) => ({ id, run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true, ...over });
const ESC = { kind: 'scope', reason: 'I changed b.txt, outside files_owned' };

// A planned task handed back with an escalation whose release evaluation passes: done, and halted by the escalation.
async function escalatedDone(e, label, by) {
  const t = await e.orch.task.create({ spec: `${label} work`, acceptance: M.PASS, policy: M.PLAN });
  const row = await M.handBack(e, by, t, { branch: 'b', head: 'h', escalate: ESC });
  assert.strictEqual(row.state, 'done', 'the release evaluation passed');
  return t;
}
// The snapshot the policy watcher gives the stall watcher (its one poll also sends the exception's own wake, consumed here).
async function snapNow(e) { const w = await e.poll(); return { snap: e.watcher.snapshot(), wakes: w }; }

test('the incident: an escalation, its wake gone, the task done: one time wake after the threshold names it and the plan-amend lift', async () => {
  const e = await M.env({ label: 'halted-incident' });
  try {
    const t = await escalatedDone(e, 'a', 'build-a');
    const first = await snapNow(e);
    assert.deepStrictEqual(first.wakes.map((w) => w.exception), ['escalation'], 'the escalation woke once');
    const ws = [worker('build-a')];
    assert.strictEqual(SQ.stallOf(first.snap, ws, new Map()), null, 'stallOf leaves the halted task out, as it did');
    assert.deepStrictEqual(SQ.haltedOf(first.snap, ws, new Map()).map((h) => [h.task, h.kind, h.state]), [[t.id, 'escalation', 'done']]);
    // done is final: the exits the wake named are refused by the core
    await assert.rejects(() => e.orch.task.create({ id: t.id, amend: true, acceptance: M.PASS }), /done/i);
    await assert.rejects(() => e.orch.task.cancel({ task_id: t.id }), (err) => !!err);

    const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), seen = new Map();
    assert.deepStrictEqual(w.poll(seen, first.snap, ws), [], 'the first sight starts the clock');
    c.tick(THRESHOLD - 1);
    assert.deepStrictEqual(w.poll(seen, (await snapNow(e)).snap, ws), [], 'one ms short');
    c.tick(1);
    const out = w.poll(seen, (await snapNow(e)).snap, ws);
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.strictEqual(out[0].event, 'stalled');
    assert.ok(out[0].text.includes(t.id), 'the task id, whole');
    assert.match(out[0].text, /escalation, done/);
    assert.match(out[0].text, /lifted by plan amend/);
    assert.match(out[0].text, /^belay: stalled 120s, /);
    assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)} bytes`);
    assert.deepStrictEqual(out[0].task_ids, [t.id]);
    c.tick(10 * THRESHOLD);
    assert.deepStrictEqual(w.poll(seen, (await snapNow(e)).snap, ws), [], 'unchanged: never again');

    // the plan amend lifts the halt (and is a row that moved): nothing more is said about it
    await e.orch.task.create({ id: t.id, amend: true, policy: M.PLAN });
    const lifted = await snapNow(e);
    assert.deepStrictEqual(SQ.haltedOf(lifted.snap, ws, new Map()), [], 'the amend lifted it');
    c.tick(1); w.poll(seen, lifted.snap, ws); c.tick(10 * THRESHOLD);
    assert.deepStrictEqual(w.poll(seen, (await snapNow(e)).snap, ws).filter((x) => x.text.includes('halted')), [], 'nothing more about the halt');
  } finally { await e.close(); }
});

test('two halted tasks, then a third that moves the rows: each unchanged state wakes once, ids whole, within the cap', async () => {
  const e = await M.env({ label: 'halted-two' });
  try {
    const a = await escalatedDone(e, 'a', 'build-a'), b = await escalatedDone(e, 'b', 'build-b');
    const ws = [worker('build-a'), worker('build-b')];
    const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), seen = new Map();
    w.poll(seen, (await snapNow(e)).snap, ws); c.tick(THRESHOLD);
    const one = w.poll(seen, (await snapNow(e)).snap, ws);
    assert.strictEqual(one.length, 1);
    assert.deepStrictEqual(one[0].task_ids.slice().sort(), [a.id, b.id].sort());
    assert.ok(Buffer.byteLength(one[0].text) <= PW.WAKE_TEXT_MAX);
    assert.ok(one[0].text.includes([a.id, b.id].sort()[0]), 'the first id is whole');
    const x = await escalatedDone(e, 'c', 'build-c'); // the rows moved
    w.poll(seen, (await snapNow(e)).snap, ws); c.tick(THRESHOLD);
    const two = w.poll(seen, (await snapNow(e)).snap, ws);
    assert.strictEqual(two.length, 1, 'moved, stalled again');
    assert.notStrictEqual(two[0].worker_id, one[0].worker_id);
    assert.ok(two[0].task_ids.includes(x.id));
    c.tick(THRESHOLD);
    assert.deepStrictEqual(w.poll(seen, (await snapNow(e)).snap, ws), []);
  } finally { await e.close(); }
});

test('a halted task with a worker really mid-turn elsewhere stays quiet; once it is between turns the wake comes', async () => {
  const e = await M.env({ label: 'halted-moving' });
  try {
    await escalatedDone(e, 'a', 'build-a');
    const { snap } = await snapNow(e);
    for (const [name, ws] of [['mid-turn', (c) => [worker('build-a'), worker('other', { mid_turn: 1, last_event_at: c.t })]]]) { // its stream is fresh at each poll
      const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), seen = new Map();
      w.poll(seen, snap, ws(c)); c.tick(10 * THRESHOLD);
      assert.deepStrictEqual(w.poll(seen, snap, ws(c)), [], name);
    }
    const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), seen = new Map();
    const streaming = () => [worker('other', { mid_turn: 1, last_event_at: c.t })];
    w.poll(seen, snap, streaming()); c.tick(10 * THRESHOLD); // moving for a long time: the clock does not run
    assert.deepStrictEqual(w.poll(seen, snap, streaming()), []);
    w.poll(seen, snap, [worker('other')]); c.tick(THRESHOLD); // between turns now
    assert.strictEqual(w.poll(seen, snap, [worker('other')]).length, 1);
  } finally { await e.close(); }
});

test('an exception the orchestrator answered is not named', async () => {
  const e = await M.env({ label: 'halted-answered' });
  try {
    // not done: the hand-back's release evaluation fails, so the task is released and halted; a re-assign answers it
    const t = await e.orch.task.create({ spec: 'w', acceptance: M.FAIL, policy: M.PLAN });
    const w1 = await e.worker('build-a');
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'build-a' });
    await w1.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h', escalate: ESC } });
    await M.evaluate(e, t.id);
    const ws = [worker('build-a')];
    const before = SQ.haltedOf((await snapNow(e)).snap, ws, new Map());
    assert.deepStrictEqual(before.map((h) => h.task), [t.id], JSON.stringify(before));
    assert.notStrictEqual(before[0].state, 'done');
    await e.orch.task.assign({ task_id: t.id, worker_id: 'build-a' }); // the answer
    assert.deepStrictEqual(SQ.haltedOf((await snapNow(e)).snap, ws, new Map()), []);
  } finally { await e.close(); }
});

// ---- rows only ----
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const idle = () => [worker('bx', { run_id: RUN }), worker('rv', { run_id: RUN })];
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
const pollTwice = (snap, ws = idle()) => { const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false }), seen = new Map(); w.poll(seen, snap, ws); c.tick(THRESHOLD); return w.poll(seen, snap, ws); };

test('a dependent of a halted task and the work behind a halted red root are covered by the one wake that names the root', () => {
  // X is merged and red, its fix step ended E8 (unanswered): X is halted, B waits behind that red, D depends on X
  const i1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', passed: false, written_at: 20, task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
  const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', outcome: 'exception', error: 'E_NOT_ASSIGNED: refused', row_ref: null, trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 90, finished_at: 100, policy_rev: 1 };
  const X = done('X', { seq: 5, integration: { state: 'merged', id: 'i1', passed: false } });
  const B = done('B', { seq: 7, integration: { state: 'not_merged', into: null } });
  const D = T('D', { depends_on: ['X'], policy: PLAN, policy_rev: 1 });
  const snap = base([X, review('X'), B, review('B'), D], { integrations: [i1], steps: [step], roundSteps: [step] });
  assert.strictEqual(SQ.stallOf(snap, idle(), new Map()), null, 'stallOf: all of it is blocked by the halt');
  assert.deepStrictEqual(SQ.haltedOf(snap, idle(), new Map()).map((h) => [h.task, h.kind]), [['X', 'E8']]);
  const out = pollTwice(snap);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['X'], 'the dependent and the work behind the red are not listed: the one halt is');
  assert.match(out[0].text, /halted, unanswered \(waits on you\): X \(E8, done\)/);
  assert.match(out[0].text, /\(E8, done\); lifted by task_create repairs, then task_assign/); // done and merged under an E8 of a failed fix_checks step: the cell E8/self/merged without the amend, which retakes nothing there (explain.cjs)
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
});

test('every halting kind, in each state it can be in, is named with lift words true for it', () => {
  const kinds = {
    escalation: (state) => T('W', { state, policy: PLAN, policy_rev: 1, handoff: { by: 'builder-1', at: 10, result: { escalate: ESC } }, written_by: 'builder-1', written_at: 20, results: rel(11) }) // evaluated (a released task with no result reads as an evaluation still out: moving),
  };
  for (const state of ['released', 'done']) {
    const snap = base([kinds.escalation(state)]);
    const hs = SQ.haltedOf(snap, idle(), new Map());
    assert.deepStrictEqual(hs.map((h) => [h.task, h.kind, h.state]), [['W', 'escalation', state]], state);
    const [wake] = pollTwice(snap);
    assert.ok(wake, state);
    assert.ok(Buffer.byteLength(wake.text) <= PW.WAKE_TEXT_MAX);
    if (state === 'done') { assert.match(wake.text, /lifted by plan amend/); assert.doesNotMatch(wake.text, /re-assign/); }
    else assert.match(wake.text, /lifted by re-assign, cancel, evaluate to done or acceptance amend, or plan amend/);
  }
  // the words are per kind: a plan amend lifts E1, E2, E5, E6, E7 and an escalation; E3 by the conflict fix (tests/run/true-remedies-e3.test.cjs); E8 by an amend (done) or cancel, re-assign or amend
  for (const k of ['E1', 'E2', 'E5', 'E6', 'E7', 'escalation']) assert.ok(PW.AMEND_LIFTS.has(k), k);
  for (const k of ['E3', 'E8']) assert.ok(!PW.AMEND_LIFTS.has(k), k);
});

test('nothing halted and nothing owed: no wake; a cancelled halted task is not named', () => {
  const W = T('W', { state: 'cancelled', policy: PLAN, policy_rev: 1, handoff: { by: 'b', at: 10, result: { escalate: ESC } } });
  assert.deepStrictEqual(SQ.haltedOf(base([W]), idle(), new Map()), []);
  assert.deepStrictEqual(pollTwice(base([])), []);
});

test('an E8 on a done task: a plan amend lifts it (the words say so), and after the amend it is not named', () => {
  const i1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', passed: false, written_at: 20, task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
  const step = { seq: 1, run_id: RUN, step: 'review', task_id: 'X', outcome: 'exception', error: 'E_SPAWN: refused', row_ref: null, trigger_table: 'task', trigger_id: 'X', trigger_seq: 5, at: 90, finished_at: 100, policy_rev: 1 };
  const X = done('X', { seq: 5, review: null });
  const snap = base([X], { integrations: [i1], steps: [step] });
  const hs = SQ.haltedOf(snap, idle(), new Map());
  assert.deepStrictEqual(hs.map((h) => [h.task, h.kind, h.state, h.lift]), [['X', 'E8', 'done', 'lifted by plan amend, or a review']]); // no refuted review of X: no fix_from_review
  const [wake] = pollTwice(snap);
  assert.match(wake.text, /\(E8, done\).*lifted by plan amend, or a review/);
  assert.deepStrictEqual(SQ.haltedOf(base([{ ...X, seq: 6, policy_rev: 2 }], { integrations: [i1], steps: [step] }), idle(), new Map()), [], 'the amend moved policy_rev: lifted');
});

test('the escalation of a fix under a done root is answered on the fix: re-assigning the fix lifts it, so the words say that beside the root\'s plan amend', () => {
  const W = done('W', { review: null });
  const F = T('F', { state: 'released', repairs: 'W', depends_on: ['W'], policy: PLAN, policy_rev: 1, acted_by: 'policy', policy_made: true, handoff: { by: 'builder-1', at: 10, result: { escalate: ESC } }, written_by: 'builder-1', written_at: 20, results: rel(11) });
  const snap = base([W, F]);
  const hs = SQ.haltedOf(snap, idle(), new Map());
  assert.deepStrictEqual(hs.map((h) => [h.task, h.kind, h.lift]), [['W', 'escalation', 'lifted by re-assign, cancel, evaluate to done or acceptance amend (the fix), or plan amend (root work)']]);
  assert.strictEqual(hs[0].on, 'F');
  const [wake] = pollTwice(snap);
  assert.match(wake.text, /W \(escalation on F\); lifted by re-assign, cancel, evaluate to done or acceptance amend \(the fix\), or plan amend \(root work\)/);
  assert.ok(Buffer.byteLength(wake.text) <= PW.WAKE_TEXT_MAX);
  assert.doesNotMatch(wake.text, /only an amend/);
});

// ---- stall-wake-waiting: a step that only waits is not movement (stall-quiet.cjs). A plan step that waits out a ... ----
{
const test = require('node:test');

const RUN = 'run-w';
const THRESHOLD = 120000, POLL = 4000;
const PLAN = { build: { worker: 'bX' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acted_by: null, trigger: null, written_at: 50, ...over });
const X = T('X', { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bX', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed: false } });
const RX = T('RX', { state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const I1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: `belay/integrate/${RUN}`, head_sha: 'h1', base_sha: 'h0', task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
const openFix = () => T('F', { repairs: 'X', depends_on: ['X'], acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 } });
const WAIT = (flag, holder = 'rv-1') => `E_NOT_NOW: the tree of F is held (${flag}: ${holder ? `worker ${holder}` : 'a worker'}; it clears when x); task F is written and is handed over once it clears; the claim is reopened and the step retaken`;
const base = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, policy_rev: 1, at: 90, finished_at: 100, worker_id: null, row_ref: null };
const skipped = (flag = 'tree_occupied', over = {}) => ({ ...base, outcome: 'skipped', error: WAIT(flag), retake_of: null, ...over });
// a retake's claim is fresh (the claim rewrites `at`): the rounds read a started claim younger than 45 minutes as the fix's answer, never as the cap
const retaken = (flag = 'tree_occupied', over = {}) => ({ ...base, outcome: 'started', error: null, at: Date.now(), claimant_pid: process.pid, finished_at: null, retake_of: WAIT(flag), ...over });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true, ...over });
const idle = () => [worker('bx'), worker('rv-1')];
const streaming = (c, id, over = {}) => worker(id, { mid_turn: 1, last_event_at: c.t, ...over }); // mid-turn, its stream fresh at this poll
const snapOf = (steps, tasks = [X, RX, openFix()], over = {}) => ({ runId: RUN, tasks, integrations: [I1], steps, failures: [], rounds: { caps: { max: 1, hard: null } }, ...over });
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (c) => createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false });

// Poll `n` times, POLL ms apart; `rowAt(i)` is the wait's row as poll i sees it. -> [{ i, at (ms since the first poll), wake }]
function run(w, c, n, rowAt, { snap = (row) => snapOf([row]), workers = idle() } = {}) {
  const out = [], t0 = c.t, seen = new Map();
  for (let i = 0; i < n; i++) { for (const wk of w.poll(seen, snap(rowAt(i)), typeof workers === 'function' ? workers(c) : workers)) out.push({ i, at: c.t - t0, wake: wk }); c.tick(POLL); }
  return out;
}
// which polls see the claim `started` (a retake in flight) and which see it `skipped` (the wait's own row)
const SAMPLINGS = {
  'every poll sees started': () => true,
  'no poll sees started': () => false,
  'alternating': (i) => i % 2 === 0,
  'started one poll in thirty': (i) => i % 30 === 29,
  'started on all but one poll in thirty': (i) => i % 30 !== 29,
};

for (const flag of ['tree_occupied', 'tree_leased']) {
  for (const [name, startedAt] of Object.entries(SAMPLINGS)) {
    test(`${flag}, ${name}: a wait that never clears wakes once after the threshold, naming what it waits for`, () => {
      const c = clock(), w = mk(c);
      const got = run(w, c, 150, (i) => (startedAt(i) ? retaken(flag) : skipped(flag))); // 600 s
      assert.strictEqual(got.length, 1, JSON.stringify(got.map((g) => [g.i, g.at])));
      assert.ok(got[0].at >= THRESHOLD && got[0].at < THRESHOLD + POLL, `at the first poll past the threshold: ${got[0].at} ms`);
      const { text } = got[0].wake;
      assert.match(text, new RegExp(`step held on E_NOT_NOW \\(waits on belay\\): fix_checks X \\(${flag} by rv-1, tree of F\\)`));
      assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(text)} bytes`);
      assert.strictEqual(got[0].wake.event, 'stalled');
    });
  }
}

test('the fingerprint does not change on a retake (the same step seq; started and waiting count alike), so the clock is not reset', () => {
  assert.strictEqual(SQ.fingerprint(snapOf([retaken()])), SQ.fingerprint(snapOf([skipped()])));
  assert.notStrictEqual(SQ.fingerprint(snapOf([retaken()])), SQ.fingerprint(snapOf([retaken('tree_occupied', { seq: 2 })])), 'a new claim row would');
});

test('a wait that clears before the threshold wakes nobody', () => {
  const c = clock(), w = mk(c), t0 = c.t;
  const assigned = { ...openFix(), seq: 11, state: 'assigned', lease: { id: 'l1', holder: 'bx', holder_role: 'worker', expired: false } };
  const handed = { ...base, outcome: 'done', row_ref: 'task:F', error: null };
  const got = run(w, c, 200, (i) => (i < 20 ? (i % 3 ? skipped() : retaken()) : handed), { snap: (row) => (row.outcome === 'done' ? snapOf([row], [X, RX, assigned]) : snapOf([row])), workers: (cl) => [cl.t - t0 < 80000 ? worker('bx') : streaming(cl, 'bx'), worker('rv-1')] }); // idle through the 80 s wait, then the builder it was handed to is working on it
  assert.deepStrictEqual(got, []);
  const c2 = clock(), w2 = mk(c2); // the opposite: the builder sits between turns and never releases
  const idleHolder = run(w2, c2, 200, (i) => (i < 20 ? (i % 3 ? skipped() : retaken()) : handed), { snap: (row) => (row.outcome === 'done' ? snapOf([row], [X, RX, assigned]) : snapOf([row])) });
  assert.strictEqual(idleHolder.length, 1, 'a stall');
  assert.match(idleHolder[0].wake.text, /halted, unanswered/, "F is blocked by the halted X: the one halt is named");
});

test('moved, then stalled again: one more wake, with another id; unchanged: never twice', () => {
  const c = clock(), w = mk(c);
  const first = run(w, c, 40, () => retaken());
  assert.strictEqual(first.length, 1);
  const moved = run(w, c, 40, () => skipped(), { snap: (row) => snapOf([row], [{ ...X, seq: 31 }, RX, openFix()]) }); // a task row of the run moved
  assert.strictEqual(moved.length, 1, 'stalled again on the new rows');
  assert.notStrictEqual(moved[0].wake.worker_id, first[0].wake.worker_id);
  assert.notStrictEqual(moved[0].wake.seq, first[0].wake.seq, 'the wake follows the run rows');
});

test('the wake id is restart-stable whichever row a poll sampled', () => {
  const ids = [];
  for (const pick of [retaken, skipped]) { const c = clock(), w = mk(c); const got = run(w, c, 40, () => pick()); assert.strictEqual(got.length, 1); ids.push(got[0].wake.worker_id); }
  assert.strictEqual(ids[0], ids[1]);
});

test('tree_leased: the holder\'s task reads assigned and the holder is between turns: the wait still wakes; another worker\'s assigned task is movement only while that worker is mid-turn', () => {
  const held = (holder) => T('H', { state: 'assigned', lease: { id: 'l9', holder, holder_role: 'worker', expired: false } });
  for (const [who, mid, wakes] of [['rv-1', false, 1], ['someone-else', true, 0], ['someone-else', false, 1]]) {
    const c = clock(), w = mk(c);
    const got = run(w, c, 80, (i) => (i % 2 ? skipped('tree_leased') : retaken('tree_leased')), { snap: (row) => snapOf([row], [X, RX, openFix(), held(who)]), workers: (cl) => [worker('bx'), worker('rv-1'), mid ? streaming(cl, who) : worker(who)] });
    assert.strictEqual(got.length, wakes, `${who}${mid ? ' mid-turn' : ' between turns'}`);
  }
  const c = clock(), w = mk(c); // no waiting step: the assigned task is movement while its holder is mid-turn
  assert.deepStrictEqual(run(w, c, 80, () => ({ ...base, outcome: 'done', row_ref: 'task:F' }), { snap: (row) => snapOf([row], [X, RX, openFix(), held('rv-1')]), workers: (cl) => [worker('bx'), streaming(cl, 'rv-1')] }), []);
});

test('a worker really mid-turn keeps a wait quiet, the holder included', () => {
  const c = clock(), w = mk(c);
  assert.deepStrictEqual(run(w, c, 80, () => retaken('tree_leased'), { workers: (cl) => [worker('bx'), streaming(cl, 'rv-1')] }), []);
});

test('a step that is really running is still movement: a first take, a retake after a pause, a merge in flight, another step started', () => {
  const merging = { id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['X'], owner_pid: process.pid, written_at: Date.now() };
  const cases = {
    'a retake after a pause': { rows: [retaken('tree_occupied', { retake_of: 'E_PAUSED: the run is paused' })] },
    'a first take (no retake_of)': { rows: [{ ...base, outcome: 'started', error: null, at: Date.now(), claimant_pid: process.pid, finished_at: null, retake_of: null }] },
    'a wait beside a merge in flight': { rows: [retaken()], integrations: [I1, merging] },
    'a wait beside a step that started first': { rows: [retaken(), { ...base, seq: 2, step: 'integrate', task_id: 'B', trigger_table: 'task', trigger_id: 'RB', outcome: 'started', error: null, at: Date.now(), claimant_pid: process.pid, retake_of: null }] },
  };
  for (const [name, k] of Object.entries(cases)) {
    const c = clock(), w = mk(c);
    assert.deepStrictEqual(run(w, c, 80, () => null, { snap: () => snapOf(k.rows, [X, RX, openFix()], k.integrations ? { integrations: k.integrations } : {}) }), [], name);
  }
});

test('a retake after the plan moved is not movement: a held step, named without a reason, wakes once', () => {
  const cases = {
    'a retake after the plan moved': 'E_NOT_NOW: the plan moved from rev 1 to rev 2 after the claim; the claim is reopened and the step retaken',
  };
  for (const [name, retake_of] of Object.entries(cases)) {
    const c = clock(), w = mk(c);
    const got = run(w, c, 150, () => retaken('tree_occupied', { retake_of }));
    assert.strictEqual(got.length, 1, name);
    assert.match(got[0].wake.text, /step held on E_NOT_NOW[^;]*fix_checks X/, name);
  }
});

test('a busy-worker wait whose busy worker is between turns holding its task still wakes, naming the worker; a paused one is the pause is another wait', () => {
  const BUSY = (extra = '') => `E_NOT_NOW: waiting for builder bX, busy with task Y${extra}, waiting since 5; the claim is reopened and the step retaken once it is free`;
  const Y = T('Y', { state: 'assigned', lease: { id: 'l7', holder: 'bX', holder_role: 'worker', expired: false } });
  for (const pick of [(i) => skipped('tree_occupied', { error: BUSY() }), (i) => retaken('tree_occupied', { retake_of: BUSY() })]) {
    const c = clock(), w = mk(c);
    const got = run(w, c, 80, pick, { snap: (row) => snapOf([row], [X, RX, openFix(), Y]), workers: [worker('bX')] });
    assert.strictEqual(got.length, 1);
    assert.match(got[0].wake.text, /fix_checks X \(bX busy with Y\)/);
  }
  const c = clock(), w = mk(c);
  const got = run(w, c, 80, () => skipped('tree_occupied', { error: BUSY(' (paused by operator)') }), { snap: (row) => snapOf([row], [X, RX, openFix(), Y]), workers: [worker('bX', { state: 'parked', pid_alive: false, paused_at: 5, paused_by: 'operator' })] });
  assert.strictEqual(got.length, 1, 'a paused worker holding its task is named as waiting on the pause');
  assert.match(got[0].wake.text, /waits on the pause: Y \(bX paused by operator\)/);
  const pausedWorker = [worker('bX', { state: 'parked', pid_alive: false, paused_at: 5, paused_by: 'operator' })];
  const st = SQ.stallOf(snapOf([skipped('tree_occupied', { error: BUSY(' (paused by operator)') })], [X, RX, openFix(), Y]), pausedWorker, new Map());
  assert.deepStrictEqual(st.paused, ['fix_checks X (operator paused its worker)'], 'the step is held on the same pause (the wake text is cut by its cap after the first segments)');
});

// ---- the real executor and a real core: the rows are the ones belay writes ----
const { test: nodeTest } = require('node:test');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

for (const flag of ['tree_occupied', 'tree_leased']) {
  guarded(nodeTest)(`real executor, ${flag}: the first take reads as movement, each retake as a wait, and the wait that never clears wakes once`, async () => {
    const e = await M.env({ label: `stall-wait-${flag}`, attach: { max_fix_rounds: 1 } });
    try {
      const { task } = await M.workDone(e, 'f');
      await M.reviewed(e, task, 'f', 'refuted');
      // The adapter's assign, refused while `gate.refuse` is set as the core refuses (tree-lease.cjs); what the stall wake sees mid-step is kept.
      const gate = { refuse: flag, seen: [] };
      const snapNow = async () => { await e.poll(); const s = e.watcher.snapshot(); return { ...s, steps: (await e.h.policy.list({})).rows, integrations: (await e.h.integration.list({})).integrations || [] }; };
      const x = e.exec({ assignFor: (stepCore) => async (a) => {
        if (!gate.refuse) return stepCore.task.assign(a);
        gate.seen.push(await snapNow());
        throw Object.assign(new Error(`the tree is not free (${flag})`), { code: 'E_PRECONDITION', detail: { task_id: 'T', tree: 't', holder: 'rv-1', [flag]: true } });
      } });
      await x.tick(); // the first take: refused
      await x.tick(); await x.tick(); // two retakes
      assert.strictEqual(gate.seen.length, 3);
      const rows = (s) => s.steps.filter((r) => r.step === 'fix');
      assert.strictEqual(rows(gate.seen[0])[0].retake_of, null, 'a first take carries nothing');
      for (const s of gate.seen.slice(1)) { const [r] = rows(s); assert.strictEqual(r.outcome, 'started'); assert.match(r.retake_of, /^E_NOT_NOW: the tree of \S+ is held \(tree_/, 'a retake carries the wait'); }
      const workers = [{ id: 'build-f', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
      assert.strictEqual(SQ.stallOf(gate.seen[0], workers, new Map()), null, 'the first take is a step started: movement');
      const st = SQ.stallOf(gate.seen[1], workers, new Map());
      assert.ok(st && st.waiting.length === 1 && /^fix \S+ \(tree_/.test(st.waiting[0]), JSON.stringify(st));
      assert.strictEqual(new Set(gate.seen.map(SQ.fingerprint)).size, 1, 'a retake does not change the fingerprint');
      const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), out = [], seen = new Map();
      for (let i = 0; i < 40; i++) { out.push(...w.poll(seen, gate.seen[i % 2 ? 1 : 2], workers)); c.tick(POLL); } // the retake in flight at every poll
      assert.strictEqual(out.length, 1);
      assert.match(out[0].text, new RegExp(`^belay: stalled 120s, no worker mid-turn, no step due; step held on E_NOT_NOW \\(waits on belay\\): fix ${task.id} \\(${flag} by rv-1, tree of \\S+\\)`));
      assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
      gate.refuse = null; // it clears: handed over, the step is done
      await x.tick();
      assert.ok(M.stepsOf(e).some((s) => s.step === 'fix' && s.outcome === 'done'));
    } finally { await e.close(); }
  });
}
}
