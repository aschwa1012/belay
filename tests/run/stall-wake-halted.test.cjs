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
