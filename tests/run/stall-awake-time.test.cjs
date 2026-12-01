'use strict';
require('../helpers/tmp.cjs');
// stall-awake-time.test.cjs — the stall check counts awake time (awake-clock.cjs): a laptop that slept is not a run that stalled, and a slow pass is not a
// laptop that slept. The awake clock is kept by a timer of its own (keepTicking), so the tests tick it once a simulated second, whatever the passes do, and
// the clock is injected: nothing sleeps. Each case has its opposite: a real stall with no sleep is woken at exactly the moment it is without the clock,
// whatever the pass length, and a sleep postpones a real stall's wake by no more than it lasted.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher, of } = require('../../src/run/stall-wake.cjs');
const SM = require('../../src/run/stall-moving.cjs');
const RM = require('../../src/run/stall-remind.cjs');
const { createAwakeClock, keepTicking } = require('../../src/run/awake-clock.cjs');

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
