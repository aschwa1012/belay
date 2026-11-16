'use strict';
require('../helpers/tmp.cjs');
// stall-wake-threshold.test.cjs — the stall wake's time-based check (stall-wake.cjs timed, stall-quiet.cjs). A run sat idle after a fix, handed
// in by the orchestrator after its step's assignment was refused (E8), had been evaluated and done: unmerged, the branch red, a reviewed work waiting
// behind the red, every worker idle, and nothing woke the orchestrator. The check wakes it once after the threshold, from rows and the injected clock:
// no sleep, no process.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');

const RUN = 'r1';
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true, ...over });
const idle = () => [worker('bx'), worker('rv')];
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });

// X: merged and red (its checks failed). Its fix step ended E8 (the assignment was refused); the orchestrator assigned the fix F by hand, the builder
// handed it back and it was evaluated: F is done, nothing carries it to the branch. B is reviewed and held, not merged, behind the red.
function stalledRows() {
  const i1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', passed: false, written_at: 20, task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
  const X = done('X', { seq: 5, integration: { state: 'merged', id: 'i1', passed: false } });
  const F = T('F', { seq: 60, state: 'done', repairs: 'X', depends_on: ['X'], written_at: 200, handoff: { by: 'bx', at: 150 }, results: rel(160) });
  const B = done('B', { seq: 7, integration: { state: 'not_merged', into: null } });
  const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', outcome: 'exception', error: 'E_NOT_ASSIGNED: refused', row_ref: null, trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 90, finished_at: 100, policy_rev: 1 };
  return base([X, review('X'), F, B, review('B')], { integrations: [i1], steps: [step], roundSteps: [step] });
}
const moved = (snap) => ({ ...snap, tasks: snap.tasks.map((t) => (t.id === 'B' ? { ...t, seq: t.seq + 1 } : t)) });
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const watcher = (c) => createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false });
const THRESHOLD = 120000;

test('the stalled state of the run: the lifted E8 halts nothing, the red branch is carried by nobody, and X and B read as owed', () => {
  const snap = stalledRows();
  assert.deepStrictEqual(PW.haltedIds(PW.derive({ ...snap, failures: [] }), snap.tasks), new Set(), 'the orchestrator acted on the E8: nothing is halted');
  assert.deepStrictEqual(SQ.stallOf(snap, idle(), new Map()), { open: [], handed: [], unmerged: ['B', 'X'], waiting: [], paused: [] });
});

test('1: after the threshold the orchestrator is woken once, with what waits on whom, within the cap', () => {
  const c = clock(), w = watcher(c), snap = stalledRows(), seen = new Map();
  assert.deepStrictEqual(w.poll(seen, snap, idle()), [], 'the first sight starts the clock');
  c.tick(THRESHOLD);
  const out = w.poll(seen, snap, idle());
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(out[0].event, 'stalled');
  assert.deepStrictEqual(out[0].task_ids, ['B', 'X']);
  assert.match(out[0].text, /^belay: stalled 120s, no worker mid-turn, no step due; 2 done, not merged, no step or fix round at work \(waits on you\): B, X\.$/);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
  assert.strictEqual(out[0].seq, 100, 'the wake id follows the run rows');
});

test('2: before the threshold no wake; unchanged after the wake no second; moved and stalled again one more', () => {
  const c = clock(), w = watcher(c), snap = stalledRows(), seen = new Map();
  w.poll(seen, snap, idle());
  c.tick(THRESHOLD - 1);
  assert.deepStrictEqual(w.poll(seen, snap, idle()), [], 'one ms short');
  c.tick(1);
  assert.strictEqual(w.poll(seen, snap, idle()).length, 1);
  c.tick(10 * THRESHOLD);
  assert.deepStrictEqual(w.poll(seen, snap, idle()), [], 'unchanged: never again');
  const snap2 = moved(snap);
  assert.deepStrictEqual(w.poll(seen, snap2, idle()), [], 'the run moved: the clock starts over');
  c.tick(THRESHOLD);
  const again = w.poll(seen, snap2, idle());
  assert.strictEqual(again.length, 1, 'moved, then stalled again');
  assert.notStrictEqual(again[0].turn, 1, 'a new wake id');
  c.tick(5 * THRESHOLD);
  assert.deepStrictEqual(w.poll(seen, snap2, idle()), []);
});

test('3: work in flight gets no wake: a worker mid-turn, an evaluation out, a merge running, a step started, a task assigned, workers unknown', () => {
  const merging = { id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: process.pid, written_at: 1000000 }; // the live owner of a merge of this clock's age
  const started = { seq: 2, run_id: RUN, step: 'integrate', task_id: 'B', outcome: 'started', trigger_table: 'task', trigger_id: 'RB', trigger_seq: 100, at: 1000000, claimant_pid: process.pid };
  const streaming = (id) => (c) => [worker(id, { mid_turn: 1, last_event_at: c.t })]; // mid-turn, its stream fresh at each poll
  const cases = {
    'a worker mid-turn': (s) => ({ snap: s, workers: streaming('bx') }),
    'an evaluation out, a check recorded as running': (s) => ({ snap: { ...s, tasks: [...s.tasks, T('N', { state: 'released', handoff: { by: 'bx', at: 1000000 } })] }, workers: idle(), activity: () => [{ kind: 'evaluation_check', ms: 1000, task_ids: ['N'] }] }),
    'a merge running': (s) => ({ snap: { ...s, integrations: [...s.integrations, merging] }, workers: idle() }),
    'a step started': (s) => ({ snap: { ...s, steps: [...s.steps, started] }, workers: idle() }),
    'a task assigned to a worker mid-turn': (s) => ({ snap: { ...s, tasks: [...s.tasks, T('N', { state: 'assigned', lease: { id: 'l1', holder: 'bx', holder_role: 'worker', expired: false } })] }, workers: streaming('bx') }),
    'the workers unknown': (s) => ({ snap: s, workers: undefined }),
  };
  for (const [name, mk] of Object.entries(cases)) {
    const c = clock(), seen = new Map(), { snap, workers, activity } = mk(stalledRows(), seen), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, activity });
    const ws = () => (typeof workers === 'function' ? workers(c) : workers);
    w.poll(seen, snap, ws()); c.tick(10 * THRESHOLD);
    assert.deepStrictEqual(w.poll(seen, snap, ws()), [], name);
  }
});

test('3b: a plan step due (the review still to be made) is the plan\'s: the work is not owed', () => {
  const snap = stalledRows();
  snap.tasks = snap.tasks.map((t) => (t.id === 'B' ? { ...t, review: null } : t)).filter((t) => t.id !== 'RB');
  const st = SQ.stallOf(snap, idle(), new Map());
  assert.ok(!st || !st.unmerged.includes('B'), JSON.stringify(st));
});

test('4: rightly idle: no tasks, or everything done and merged, never wakes', () => {
  const merged = (id) => done(id, { integration: { state: 'merged', id: `i-${id}`, passed: true } });
  for (const tasks of [[], [merged('X'), review('X'), merged('B'), review('B')]]) {
    const c = clock(), w = watcher(c), snap = base(tasks), seen = new Map();
    w.poll(seen, snap, idle()); c.tick(100 * THRESHOLD);
    assert.deepStrictEqual(w.poll(seen, snap, idle()), [], `${tasks.length} tasks`);
  }
});

test('5: rightly idle: builders kept idle for a fix round while their work is in review (a reviewer holds the review)', () => {
  const X = done('X', { review: { state: 'unreviewed', review_id: 'RX' }, integration: { state: 'not_merged', into: null } });
  const RX = T('RX', { state: 'assigned', acceptance: { verdict: true }, depends_on: ['X'], lease: { id: 'l9', holder: 'rv', holder_role: 'worker', expired: false } });
  const c = clock(), w = watcher(c), seen = new Map(), snap = base([X, RX]);
  const ws = () => [worker('b-X'), worker('rv', { mid_turn: 1, last_event_at: c.t })]; // the reviewer is really at work: its stream is fresh at each poll
  w.poll(seen, snap, ws()); c.tick(100 * THRESHOLD);
  assert.deepStrictEqual(w.poll(seen, snap, ws()), []);
  const idleReviewer = [worker('b-X'), worker('rv', { mid_turn: 0 })]; // the opposite: the reviewer sits between turns with the review never handed back
  const c2 = clock(), w2 = watcher(c2);
  w2.poll(seen, snap, idleReviewer); c2.tick(THRESHOLD);
  const out = w2.poll(seen, snap, idleReviewer);
  assert.strictEqual(out.length, 1);
  assert.match(out[0].text, /cause unknown: RX \(assigned to rv, running\)/);
});

test('E: a halt with its exception unanswered is excluded; once lifted and stalled again it counts', () => {
  const snap = stalledRows();
  const halted = { ...snap, tasks: snap.tasks.filter((t) => t.id !== 'F') }; // no orchestrator act after the E8: it stays halted
  assert.deepStrictEqual(PW.haltedIds(PW.derive({ ...halted, failures: [] }), halted.tasks), new Set(['X']));
  assert.strictEqual(SQ.stallOf(halted, idle(), new Map()), null, 'X is halted on its unanswered E8: B waits behind that red, and the exception wake has gone');
  const dep = { ...halted, tasks: [...halted.tasks.filter((t) => t.id !== 'B' && t.id !== 'RB'), T('D', { depends_on: ['X'], policy: PLAN })] };
  assert.strictEqual(SQ.stallOf(dep, idle(), new Map()), null, 'an open task that depends on the halted one is blocked by it too');
  const other = { ...halted, tasks: [...halted.tasks, T('N', { policy: { ...PLAN, build: null } })] };
  assert.deepStrictEqual(SQ.stallOf(other, idle(), new Map()).open, ['N'], 'work the halt does not touch still counts');
  assert.deepStrictEqual(SQ.stallOf(snap, idle(), new Map()).unmerged, ['B', 'X'], 'lifted: it counts');
});

test('an E_NOT_NOW step held past the threshold wakes once, naming the step and who it waits on', () => {
  const i1 = stalledRows().integrations[0];
  const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', outcome: 'skipped', error: 'E_NOT_NOW: the builder is busy', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 90, finished_at: 100, policy_rev: 1 };
  const snap = base([done('X', { seq: 5, integration: { state: 'merged', id: 'i1', passed: false } }), review('X')], { integrations: [i1], steps: [step], roundSteps: [step] });
  const c = clock(), w = watcher(c), seen = new Map();
  const st = SQ.stallOf(snap, idle(), seen);
  assert.deepStrictEqual(st && st.waiting, ['fix_checks X']);
  w.poll(seen, snap, idle()); c.tick(THRESHOLD);
  const out = w.poll(seen, snap, idle());
  assert.strictEqual(out.length, 1);
  assert.match(out[0].text, /step held on E_NOT_NOW \(waits on belay\): fix_checks X/);
  c.tick(THRESHOLD);
  assert.deepStrictEqual(w.poll(seen, { ...snap, steps: [{ ...step, at: 500 }] }, idle()), [], 'a retake of the same step is not movement');
});

test('the threshold is idle-remind\'s 120 s, and its knob works only in test mode', () => {
  const saved = { m: process.env.BELAY_TEST_MODE, k: process.env.BELAY_STALL_WAKE_MS };
  try {
    delete process.env.BELAY_TEST_MODE; process.env.BELAY_STALL_WAKE_MS = '5';
    assert.strictEqual(SQ.thresholdMs(), 120000);
    process.env.BELAY_TEST_MODE = '1';
    assert.strictEqual(SQ.thresholdMs(), 5);
  } finally { for (const [k, v] of [['BELAY_TEST_MODE', saved.m], ['BELAY_STALL_WAKE_MS', saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('the idle close names done-unmerged work as it names open tasks, once per state', async () => {
  const w = createStallWatcher({ core: {}, runId: RUN, planned: () => true });
  const snap = stalledRows();
  const first = await w.atClose(snap);
  assert.ok(first && first.event === 'stalled' && first.task_ids.join() === 'B,X', JSON.stringify(first));
  assert.ok(Buffer.byteLength(first.text) <= PW.WAKE_TEXT_MAX);
  assert.strictEqual(await w.atClose(snap), null, 'told once: the close goes ahead');
  assert.deepStrictEqual(w.record().closed_open, ['B', 'X']);
});

test('an E_NOT_NOW wait on an operator pause says so, not belay', () => {
  const i1 = stalledRows().integrations[0];
  const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder b-X, busy with task T9 (paused by operator), waiting since 5', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 90, finished_at: 100, policy_rev: 1 };
  const snap = base([done('X', { seq: 5, integration: { state: 'merged', id: 'i1', passed: false } }), review('X')], { integrations: [i1], steps: [step], roundSteps: [step] });
  const c = clock(), w = watcher(c), seen = new Map();
  w.poll(seen, snap, idle()); c.tick(THRESHOLD);
  const out = w.poll(seen, snap, idle());
  assert.strictEqual(out.length, 1);
  assert.match(out[0].text, /waits on the pause: fix_checks X \(operator paused its worker\)/);
  assert.doesNotMatch(out[0].text, /waits on belay/);
});
