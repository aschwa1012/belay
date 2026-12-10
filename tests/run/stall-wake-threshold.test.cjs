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
const SM = require('../../src/run/stall-moving.cjs');
const RM = require('../../src/run/stall-remind.cjs');
const { createAwakeClock, keepTicking } = require('../../src/run/awake-clock.cjs');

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
  // X is merged and red, B is not merged: both are "not landed", and the words say so (they used to call both "not merged")
  assert.match(out[0].text, /^belay: stalled 120s, no worker mid-turn, no step due; 2 done, not landed \(not merged, or merged with checks failed or unfinished\), no step or fix round at work \(waits on you\): B, X\.$/);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
  assert.strictEqual(out[0].seq, 100, 'the wake id follows the run rows');
});

test('1b: what is listed as not landed: merged work with red or unfinished checks and unmerged work, never work merged with green checks', () => {
  const landed = (over) => ({ state: 'merged', id: 'i1', ...over });
  const withX = (xi, bi) => { const s = stalledRows(); return { ...s, tasks: s.tasks.map((t) => (t.id === 'X' ? { ...t, integration: xi } : t.id === 'B' ? { ...t, integration: bi } : t)) }; };
  const unmerged = (snap) => SQ.unmergedOf(snap);
  assert.deepStrictEqual(unmerged(withX(landed({ passed: false }), { state: 'not_merged', into: null })), ['B', 'X'], 'merged red is listed with the unmerged');
  assert.deepStrictEqual(unmerged(withX(landed({ passed: true, checks_unfinished: ['npm test'] }), landed({ id: 'i2', passed: true }))), ['X'], 'merged with checks unfinished is listed');
  assert.deepStrictEqual(unmerged(withX(landed({ passed: true }), landed({ id: 'i2', passed: true }))), [], 'merged and green: nothing is listed');
  assert.deepStrictEqual(unmerged(withX(landed({ passed: true }), { state: 'not_merged', into: null })), ['B'], 'unmerged is listed');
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
  assert.match(first.text, /2 done, not landed, no step or fix round at work: B, X\./, first.text); // X is merged and red: not "not merged". The close's tail keeps the label short: its room is the closing sentence's
  assert.doesNotMatch(first.text, /not merged, no step/);
  assert.strictEqual(await w.atClose(snap), null, 'told once: the close goes ahead');
  assert.deepStrictEqual(w.record().closed_open, ['B', 'X']);
});

// The close wake at its worst case: uuid ids. Whatever the cap forces out, the closing sentence is never what goes: the open list gives up ids first, then the not-landed tail, then
// the tail names none and counts. The table: bytes of the close wake for each id mix, all within the cap and with the sentence whole.
const U = (n) => `${n}`.repeat(8).padEnd(8, '0') + '-aaaa-bbbb-cccc-' + `${n}`.repeat(12);
const CLOSING = 'The run closes when you next end a turn with no worker mid-turn, and';
const uuidRows = (keep, openIds = []) => {
  const map = { X: U(1), RX: U(2), B: U(3), RB: U(4) };
  const s = JSON.parse(JSON.stringify(stalledRows()).replace(/"(X|RX|B|RB)"/g, (_, k) => `"${map[k]}"`));
  const drop = keep.includes(U(3)) ? new Set() : new Set([U(3), U(4)]); // B and its review
  const tasks = s.tasks.filter((t) => !drop.has(t.id));
  return { ...s, tasks: tasks.concat(openIds.map((id) => T(id, { seq: 90 }))), integrations: s.integrations.map((i) => ({ ...i, task_ids: i.task_ids.map((x) => map[x] || x) })) };
};
test('the close wake with uuid ids keeps its closing sentence whole at every mix of open and not-landed ids', async () => {
  const table = [], timeTable = [];
  for (const [label, keep, open] of [['1 not landed', [U(1)], []], ['2 not landed', [U(1), U(3)], []], ['2 not landed, 1 open', [U(1), U(3)], [U(6)]], ['1 not landed, 2 open', [U(1)], [U(6), U(7)]], ['2 not landed, 3 open', [U(1), U(3)], [U(6), U(7), U(8)]]]) {
    const w = createStallWatcher({ core: {}, runId: RUN, planned: () => true });
    const got = await w.atClose(uuidRows(keep, open));
    assert.ok(got && got.event === 'stalled', `${label}: ${JSON.stringify(got)}`);
    const bytes = Buffer.byteLength(got.text);
    table.push(`${label}: ${bytes}`);
    assert.ok(bytes <= PW.WAKE_TEXT_MAX, `${label}: ${bytes} bytes: ${got.text}`);
    assert.ok(got.text.includes(CLOSING), `${label}: the closing sentence was cut: ${got.text}`);
    assert.ok(/(they stay open|it stays unlanded)\.$/.test(got.text), `${label}: ${got.text}`);
    assert.match(got.text, /done, not landed/, label);
    for (const m of got.text.match(/[0-9]{8}-aaaa-bbbb-cccc-[0-9]{12}/g) || []) assert.ok(/^(\d)\1{7}-aaaa-bbbb-cccc-\1{12}$/.test(m), `${label}: an id was cut: ${m}`);
    // The time wake over the same rows: it shrinks by its own tiers and stays inside the cap, with the kind named.
    const c = clock(), tw = watcher(c), seen = new Map(), snap = uuidRows(keep, open);
    tw.poll(seen, snap, idle()); c.tick(THRESHOLD);
    const out = tw.poll(seen, snap, idle());
    assert.strictEqual(out.length, 1, label);
    assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${label}: ${out[0].text}`);
    if (!open.length) assert.match(out[0].text, /done, not landed/, label); // with open uuid ids beside them the time wake drops whole kinds by its own rule (the close names every kind), as it did before the words changed
    for (const m of out[0].text.match(/[0-9]{8}-aaaa-bbbb-cccc-[0-9]{0,12}/g) || []) assert.ok(/^(\d)\1{7}-aaaa-bbbb-cccc-\1{12}$/.test(m), `${label}: an id was cut in the time wake: ${m}`);
    timeTable.push(`${label}: ${Buffer.byteLength(out[0].text)}`);
  }
  console.log(`close wake bytes (cap ${PW.WAKE_TEXT_MAX}): ${table.join('; ')}`);
  console.log(`time wake bytes: ${timeTable.join('; ')}`);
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

// ---- stall-awake-time: the stall check counts awake time (awake-clock.cjs): a laptop that slept is not a run that stalled, ... ----
{
const { createStallWatcher, of } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const MIN = 60000;
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const snapOf = (tasks) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } });
const midTurn = (lastEventAt) => ({ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 1, pid: process.pid, pid_alive: true, last_event_at: lastEventAt, started_at: lastEventAt });
const idleWorker = () => ({ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true, last_event_at: 1 });
const open = () => snapOf([T('t-open', { policy: PLAN, policy_rev: 1, written_at: 1 })]);
const clock = (t0 = 1_700_000_000_000) => { const c = { t: t0, now: () => c.t }; return c; };
// A watcher over the injected clock, with or without the awake clock it is given in a real run.
const watcherOf = (c, withClock, reminders = false) => { const awake = withClock ? createAwakeClock({ now: c.now }) : null; return { awake, w: createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders, ...(awake ? { awake } : {}) }) }; };

// `seconds` simulated seconds. The awake clock's own timer fires every second; the watcher's pass runs every `every` seconds (a slow pass, or a long poll_ms,
// is a long `every`). -> [{ at, x }] the wakes.
function run({ w, awake }, c, seconds, workerAt, { every = 1, snap = open() } = {}) {
  const seen = new Map(); const wakes = [];
  for (let i = 1; i <= seconds; i += 1) {
    c.t += 1000;
    if (awake) awake.tick(c.t);
    if (i % every !== 0) continue;
    for (const x of w.poll(seen, snap, [workerAt(c.t)])) wakes.push({ at: c.t, x });
  }
  return wakes;
}

test('a 30-minute sleep with a worker mid-turn and the work moving: no stall wake after the resume (it wakes on the wall clock alone)', () => {
  const sleepy = (withClock) => {
    const c = clock(); const h = watcherOf(c, withClock);
    let last = c.t;
    assert.deepStrictEqual(run(h, c, 10, (t) => { last = t; return midTurn(last); }), []); // ten awake seconds with events
    c.t += 30 * MIN; // the lid closes
    return run(h, c, 200, () => midTurn(last)); // 200 s after the wake, no event yet (a model call in flight)
  };
  assert.ok(sleepy(false).length >= 1, 'control: on the wall clock the worker reads as not moving and the stall wake goes out');
  assert.deepStrictEqual(sleepy(true), [], 'with awake time the worker moved 10 s ago and moves for five minutes');
});

test('a worker that really goes silent mid-turn is not moving after its bound, with or without the clock, at the same moment', () => {
  const at = (withClock) => { const c = clock(); const h = watcherOf(c, withClock); const t0 = c.t; const w = run(h, c, 600, () => midTurn(t0)); return w.length ? w[0].at - t0 : null; };
  const bare = at(false);
  assert.ok(bare !== null && bare >= 300000, `the base wakes only after the 300 s bound plus the threshold: ${bare}`);
  assert.strictEqual(at(true), bare);
});

test('a real stall with no sleep is woken at exactly the moment it is without the clock, at one-second polls', () => {
  const at = (withClock) => { const c = clock(); const h = watcherOf(c, withClock); const t0 = c.t; return run(h, c, 300, idleWorker).map((x) => [x.at - t0, x.x.worker_id]); };
  const bare = at(false);
  assert.strictEqual(bare.length, 1);
  assert.deepStrictEqual(at(true), bare);
  assert.strictEqual(bare[0][0], 121000, 'the first poll starts the clock; the wake follows at 120 s');
});

test('a slow pass or a long poll interval is not the host asleep: passes 62 s apart wake a real stall at the same moment as without the clock', () => {
  for (const every of [62, 61, 90, 120]) {
    const at = (withClock, worker) => { const c = clock(); const h = watcherOf(c, withClock, true); const t0 = c.t; return run(h, c, 6 * 3600, worker(t0), { every }).slice(0, 6).map((x) => [x.at - t0, x.x.worker_id.replace(/^.*:/, '')]); };
    const idleFirst = () => idleWorker; const hang = (t0) => () => midTurn(t0);
    for (const worker of [idleFirst, hang]) {
      const bare = at(false, worker);
      assert.ok(bare.length >= 3, `the base wakes and reminds (${every} s passes): ${JSON.stringify(bare)}`);
      assert.deepStrictEqual(at(true, worker), bare, `${every} s between passes, the awake clock ticking each second: identical wakes and reminders`);
    }
  }
});

test('the real gap in the clock\'s own timer is still a sleep, whatever the passes do: a 30-minute jump between two passes 62 s apart', () => {
  const at = (withClock) => {
    const c = clock(); const h = watcherOf(c, withClock); const t0 = c.t;
    run(h, c, 62, idleWorker, { every: 62 }); // the first pass starts the stall's clock
    c.t += 30 * MIN;
    return run(h, c, 400, idleWorker, { every: 62 }).map((x) => x.at - t0);
  };
  const bare = at(false); const awake = at(true);
  assert.ok(bare.length >= 1 && awake.length >= 1);
  assert.ok(awake[0] >= bare[0], 'the awake clock never wakes earlier');
  assert.ok(awake[0] > 30 * MIN, 'it waits for awake time after the resume');
});

test('a sleep postpones a real stall\'s wake by no more than the sleep, and never lets it go unsent', () => {
  const at = (withClock) => { const c = clock(); const h = watcherOf(c, withClock); const t0 = c.t; run(h, c, 30, idleWorker); c.t += 10 * MIN; const w = run(h, c, 300, idleWorker); return w.length ? w[0].at - t0 : null; };
  const bare = at(false); const awake = at(true);
  assert.ok(awake !== null && bare !== null && awake >= bare);
  assert.ok(awake - bare <= 10 * MIN && awake - bare <= 120000, `postponed by ${awake - bare} ms`);
});

test('the readings of the pure check take awake time: age() from the context, and the wall clock when none is given', () => {
  const awake = createAwakeClock();
  const T0 = 1_700_000_000_000;
  awake.tick(T0); awake.tick(T0 + 30 * MIN);
  const snap = snapOf([]); const w = midTurn(T0); const now = T0 + 30 * MIN + 1000;
  assert.strictEqual(SM.workerMoves(w, SM.ctxOf(snap, { now, awake })), true);
  assert.strictEqual(SM.workerMoves(w, SM.ctxOf(snap, { now })), false, 'no clock: the wall age is 30 minutes');
  assert.strictEqual(SM.ctxOf(snap, { now: T0 + 5 }).age(T0), 5);
  assert.strictEqual(SM.workerMoves(w, SM.ctxOf(snap, {})), true, 'no clock at all (a direct call of the pure reading): unchanged');
  const step = { claimant_pid: process.pid, at: T0 };
  assert.strictEqual(SM.stepMoves(step, SM.ctxOf(snap, { now, awake })), true);
  assert.strictEqual(SM.stepMoves(step, SM.ctxOf(snap, { now })), false);
  assert.strictEqual(SM.mergeMoves({ written_at: T0 }, SM.ctxOf(snap, { now, awake })), true);
  assert.strictEqual(SM.mergeMoves({ written_at: T0 }, SM.ctxOf(snap, { now })), false);
});

test('a running evaluation check is aged in awake time: 20 minutes of it and a 12-minute sleep is still a check that moves', () => {
  const T0 = 1_700_000_000_000;
  const awake = createAwakeClock();
  for (let s = 0; s <= 20 * 60; s += 30) awake.tick(T0 + s * 1000); // twenty awake minutes
  awake.tick(T0 + 32 * MIN); // twelve asleep
  const now = T0 + 32 * MIN;
  const snap = snapOf([T('t1', { state: 'released', handoff: { by: 'bx', at: T0 } })]);
  const check = [{ kind: 'evaluation_check', task_ids: ['t1'], ms: now - T0, since: T0 }]; // activity.cjs: ms is wall time since `since`
  const ctx = (a) => SM.ctxOf(snap, { now, ...(a ? { awake: a } : {}), activity: () => check });
  assert.strictEqual(SM.evalMoves(snap.tasks[0], ctx(null)), false, 'control: on the wall clock the check is 32 minutes old and no longer moves');
  assert.strictEqual(SM.evalMoves(snap.tasks[0], ctx(awake)), true, 'in awake time it is 20 minutes old');
});

test('reminders after a sleep: the schedule runs on awake quiet time, so a sleep fires no catch-up reminder and the next one is at the next awake mark', () => {
  const afterSleep = (withClock) => {
    const c = clock(); const t0 = c.t;
    const snap = snapOf([T('t-open', { policy: PLAN, policy_rev: 1, written_at: t0 })]);
    const h = watcherOf(c, withClock, true);
    assert.strictEqual(run(h, c, 130, idleWorker, { snap }).length, 1); // the time wake, at 120 s
    c.t += 60 * MIN; // an hour asleep
    const wake = c.t;
    return run(h, c, 300, idleWorker, { snap }).map((x) => [x.at - wake, x.x.worker_id.replace(/^.*:/, '')]);
  };
  const bare = afterSleep(false);
  assert.ok(bare.length >= 1 && bare[0][0] <= 2000, `control: the wall clock sends a catch-up reminder at the first poll after the wake-up: ${JSON.stringify(bare)}`);
  const awake = afterSleep(true);
  assert.strictEqual(awake.length, 1);
  assert.ok(awake[0][0] > 100000 && /^r1$/.test(awake[0][1]), `no reminder at the wake-up; the 240 s mark of awake quiet time comes after it: ${JSON.stringify(awake)}`);
});

test('a hang just before a sleep: the quiet span adds the silent bound in awake time, so the reminder does not overstate the minutes', () => {
  const T0 = 1_700_000_000_000;
  const awake = createAwakeClock();
  awake.tick(T0); awake.tick(T0 + 60000); awake.tick(T0 + 60000 + 30 * MIN); // slept a minute after the last event
  const snap = { ...open(), tasks: [T('t-open', { state: 'assigned', policy: PLAN, policy_rev: 1, written_at: 1, lease: { id: 'L', holder: 'bx', holder_role: 'worker' } })] };
  const w = midTurn(T0);
  assert.strictEqual(RM.quietSince(snap, [w]), T0 + 300000, 'wall time: last event plus the bound, inside the sleep');
  assert.strictEqual(RM.quietSince(snap, [w], awake), T0 + 60000 + 30 * MIN + 240000, 'awake time: four more awake minutes after the wake-up');
  assert.strictEqual(awake.afterAwake(T0, 300000), T0 + 60000 + 30 * MIN + 240000);
  assert.strictEqual(createAwakeClock().afterAwake(T0, 300000), T0 + 300000, 'no sleep: plain addition');
});

test('keepTicking: a timer of its own, unref\'d, stopped on request; a real gap between its firings is a sleep, a slow pass is not', () => {
  const awake = createAwakeClock(); let t = 1_700_000_000_000; let fire = null; let unref = false; let cleared = 0;
  const tk = keepTicking(awake, { now: () => t, setTimer: (fn, ms) => { assert.strictEqual(ms, 1000); fire = fn; return { unref: () => { unref = true; } }; }, clearTimer: () => { cleared += 1; } });
  assert.strictEqual(unref, true, 'it never keeps the process alive');
  for (let i = 0; i < 300; i += 1) { t += 1000; fire(); } // five minutes of seconds, however long the passes between them were
  assert.deepStrictEqual(awake.intervals(), []);
  t += 30 * MIN; fire();
  assert.strictEqual(awake.intervals().length, 1);
  tk.stop(); assert.strictEqual(cleared, 1);
});

test('of(): with awakeTime the watcher is given an awake clock with its ticker, which stops with it; without, none is made', () => {
  let made = 0; let stopped = 0; const t = 1_700_000_000_000;
  const state = {};
  const w = of(state, { core: {}, runId: RUN, now: () => t, awakeTime: true, awakeTimer: { setTimer: () => { made += 1; return {}; }, clearTimer: () => { stopped += 1; } } });
  assert.strictEqual(of(state, { core: {}, runId: RUN, awakeTime: true }), w, 'one watcher a run, one timer');
  assert.strictEqual(made, 1);
  state.stallTicker.stop(); assert.strictEqual(stopped, 1);
  const plain = {}; of(plain, { core: {}, runId: RUN });
  assert.strictEqual(plain.stallTicker, undefined);
});
}
