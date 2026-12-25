'use strict';
require('../helpers/tmp.cjs');
// stall-remind.test.cjs — the stall wake's reminders (stall-remind.cjs, stall-wake.cjs timed): while the state stays unchanged the orchestrator is woken again at 2 (the
// time wake), 4, 8, 16, 32 and 64 minutes of quiet and every hour after, each with its own id; the index comes from the rows' write times and the clock, so a rebuilt
// watcher computes the same ids. Through the injected clock: no sleep, no process.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const RM = require('../../src/run/stall-remind.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const RUN = 'r1';
const MIN = 60000;
const W = 1000000; // the run's last write
const LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'merged', id: `i-${id}`, passed: true }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
// owed: each id is done, reviewed and not merged, and nothing is at work on it
const stalled = (seq = 100, at = W, ids = ['X']) => base(ids.flatMap((id) => [done(id, { seq, written_at: at, integration: { state: 'not_merged', into: null } }), review(id)]));
const clock = (t0 = W) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (c) => createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: (p) => p === LIVE });
// Polls every 10 s from the clock's now for `total` ms. -> [{ at: ms since `from`, wake }]
function drive(c, w, snap, { total, workers = [worker('bx')], seen = new Map(), from = c.t } = {}) {
  const out = [], end = c.t + total;
  while (c.t <= end) { for (const wake of w.poll(seen, typeof snap === 'function' ? snap(c) : snap, workers)) out.push({ at: c.t - from, wake }); c.tick(10000); }
  return out;
}
const mod = () => import(pathToFileURL(path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs')).href);
const idsOf = (out) => out.map((o) => wakeId(RUN, o.wake));
const at10 = (out) => out.map((o) => Math.round(o.at / 10000) * 10000);

test('the slots: none before 2 minutes, the time wake, then doubling to 64 minutes and every hour, without end', () => {
  assert.strictEqual(RM.indexOf(2 * MIN - 1), -1);
  assert.deepStrictEqual([2, 3, 4, 7, 8, 15, 16, 31, 32, 64, 123, 124, 183, 184].map((m) => RM.indexOf(m * MIN)), [0, 0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6, 7]);
  assert.strictEqual(RM.indexOf(8 * 60 * MIN) + 1, 12, 'twelve wakes in eight hours');
  for (let h = 2; h < 24 * 7; h += 1) assert.strictEqual(RM.indexOf((h + 1) * 60 * MIN) - RM.indexOf(h * 60 * MIN), 1, `one more in the hour after hour ${h}`);
});

test('a worker the operator paused: the first wake, no reminder while that pause is all the run waits on, and reminders again once it ends', () => {
  const lease = { id: 'l', holder: 'bx', holder_role: 'worker', expired: false };
  const held = T('N', { state: 'assigned', lease }), next = T('M', { depends_on: ['N'] });
  const paused = (by) => [worker('bx', { state: 'paused', pid_alive: false, paused_at: W, paused_by: by })];
  const run = (tasks, by) => { const c = clock(); c.tick(10000); const w = mk(c); return { c, w, out: drive(c, w, base(tasks), { total: 9 * MIN, workers: paused(by), from: W }) }; };
  const { c, w, out } = run([held, next], 'operator:77');
  assert.deepStrictEqual(at10(out), [130000], 'the task behind the paused one waits on the pause too');
  const r = c.t;
  assert.deepStrictEqual(at10(drive(c, w, base([held, next]), { total: 5 * MIN, from: r })), [2 * MIN], 'resumed and idle: the threshold to start a turn, then the reminder the quiet has reached');
  assert.strictEqual(run([held, T('P')], 'operator:77').out.length, 3, 'an open task beside it is a cause of its own');
  assert.strictEqual(run([held, T('C', { state: 'cancelled' }), T('M', { depends_on: ['N', 'C'] })], 'operator:77').out.length, 3, 'a task that also depends on a cancelled one never starts by itself');
  for (const by of ['orchestrator:77', 'operator:77 [budget (run)]']) assert.strictEqual(run([held], by).out.length, 3, `${by} is not the operator's own pause`);
});

test('an operator\'s pause that begins after reminders went out and ends with a stop: no reminder during it, and no long silence after it', () => {
  const snap = base([T('N', { state: 'assigned', lease: { id: 'l', holder: 'bx', holder_role: 'worker', expired: false } })]);
  const c = clock(); c.tick(10000);
  const w = mk(c), part = (total, over) => at10(drive(c, w, snap, { total: total * MIN, from: W, workers: [worker('bx', over)] })).map((ms) => ms / MIN);
  assert.deepStrictEqual(part(130).slice(1), [4, 8, 16, 32, 64, 124]);
  assert.deepStrictEqual(part(120, { state: 'paused', pid_alive: false, paused_at: c.t, paused_by: 'operator:77' }), []);
  const stopped = Math.round((c.t - W) / 10000) / 6;
  assert.deepStrictEqual(part(60, { state: 'stopped', pid_alive: false }).map((m) => Math.round(m)), [Math.round(stopped + 2), 304], 'the threshold after the stop, then the schedule goes on');
});

test('an unchanged stall wakes at each reminder time, once, each with a new id, and never between', () => {
  const c = clock(); c.tick(10000);
  const out = drive(c, mk(c), stalled(), { total: 80 * MIN, from: W });
  assert.deepStrictEqual(at10(out), [130000, 4 * MIN, 8 * MIN, 16 * MIN, 32 * MIN, 64 * MIN]);
  assert.strictEqual(new Set(idsOf(out)).size, out.length, 'every wake has its own id');
  assert.ok(out.every((o, i) => (i === 0 ? /^belay: stalled \d+s/ : /^belay: reminder, still stalled (?:\d+ h )?\d+ min on the same state/).test(o.wake.text)), out.map((o) => o.wake.text).join('\n'));
  assert.ok(out.every((o) => Buffer.byteLength(o.wake.text) <= PW.WAKE_TEXT_MAX && o.wake.task_ids.includes('X') && /X/.test(o.wake.text)));
  assert.match(out[3].wake.text, /still stalled 16 min/);
});

test('a state that moves ends the reminders, and its schedule starts over', () => {
  const c = clock(); c.tick(10000);
  const w = mk(c), seen = new Map();
  const first = drive(c, w, stalled(), { total: 9 * MIN, seen });
  assert.strictEqual(first.length, 3, 'the time wake, 4 and 8 minutes');
  const m = c.t; // the run moves: a row is rewritten
  const next = drive(c, w, stalled(101, m), { total: 9 * MIN, seen, from: m });
  assert.deepStrictEqual(at10(next), [2 * MIN, 4 * MIN, 8 * MIN], 'the new state: its own wake and reminders');
  assert.strictEqual(new Set([...idsOf(first), ...idsOf(next)]).size, 6, 'no id of the old state is used again');
});

test('a watcher rebuilt mid-schedule over the same rows gives the same ids: no repeat and no gap', async () => {
  const { decide } = await mod();
  const c = clock(); c.tick(10000);
  const a = drive(c, mk(c), stalled(), { total: 80 * MIN, from: W });
  const c2 = clock(W + 5 * MIN); // the publisher restarted five minutes in
  const b = drive(c2, mk(c2), stalled(), { total: 75 * MIN - 10000, from: W });
  const known = new Set(idsOf(a));
  assert.ok(idsOf(b).every((id) => known.has(id)), 'a rebuilt watcher invents no id');
  const delivered = new Set(idsOf(a).slice(0, 2)); // the first two were delivered before the restart
  const fresh = b.filter((o) => decide({ kind: 'wake', id: wakeId(RUN, o.wake), text: o.wake.text }, delivered) === 'submit');
  assert.deepStrictEqual(fresh.map((o) => wakeId(RUN, o.wake)), idsOf(a).slice(2), 'every reminder after the delivered ones is submitted once, none repeated');
});

test('the mod does not drop a reminder as already delivered', async () => {
  const { decide } = await mod();
  const c = clock(); c.tick(10000);
  const out = drive(c, mk(c), stalled(), { total: 5 * MIN });
  assert.strictEqual(out.length, 2);
  const delivered = new Set([wakeId(RUN, out[0].wake)]);
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, out[1].wake), text: out[1].wake.text }, delivered), 'submit');
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, out[0].wake), text: out[0].wake.text }, delivered), 'skip');
});

test('a run that is done, paused or rightly working is silent at every reminder time', () => {
  const lease = { id: 'l', holder: 'bx', holder_role: 'worker', expired: false };
  const rows = {
    merged: [base([done('X'), review('X')]), () => [worker('bx')]],
    paused: [{ ...stalled(), run: { paused_at: W - 1, paused_by: 'operator' } }, () => [worker('bx')]],
    working: [base([T('N', { state: 'assigned', lease })]), (cl) => [worker('bx', { mid_turn: 1, last_event_at: cl.t })]],
  };
  for (const [name, [snap, workersAt]] of Object.entries(rows)) {
    const c = clock(); c.tick(10000);
    const w = mk(c), seen = new Map(), out = [];
    while (c.t <= W + 80 * MIN) { out.push(...w.poll(seen, snap, workersAt(c))); c.tick(10000); }
    assert.deepStrictEqual(out, [], name);
  }
});

test('a pause that ends restarts the reminders: the quiet is counted from the resume', () => {
  const c = clock(); c.tick(10000);
  const w = mk(c), seen = new Map();
  drive(c, w, { ...stalled(), run: { paused_at: W, paused_by: 'operator' } }, { total: 30 * MIN, seen });
  const r = c.t;
  const out = drive(c, w, stalled(), { total: 5 * MIN, seen, from: r });
  assert.deepStrictEqual(at10(out), [2 * MIN, 4 * MIN - 10000], "counted from the last poll that saw the pause");
});

test('a reminder with long ids stays within the cap and names whole ids', () => {
  const UID = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const c = clock(); c.tick(10000);
  const out = drive(c, mk(c), stalled(100, W, [1, 2, 3, 4, 5, 6].map(UID)), { total: 20 * MIN });
  assert.strictEqual(out.length, 4);
  for (const o of out) {
    assert.ok(Buffer.byteLength(o.wake.text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(o.wake.text)} bytes`);
    for (const m of o.wake.text.matchAll(/\d{8}-aaaa/g)) assert.ok(o.wake.text.includes(UID(Number(m[0].slice(0, 8)))), 'an id cut');
  }
});

test('reminders follow a hand-back stall wake, which already counts as the first wake of the stall', () => {
  const plan = { build: null, review: { worker: 'rv' } };
  const snap = base([T('N', { policy: plan, policy_rev: 1 })]);
  const c = clock(); c.tick(10000);
  const w = mk(c), seen = { absorbed: [{ worker_id: 'bx', task_ids: ['P'] }], pending: new Map() };
  const hb = w.poll(seen, snap, [worker('rv')]);
  assert.strictEqual(hb.length, 1);
  assert.strictEqual(hb[0].worker_id, `stall:${RUN}`);
  const out = drive(c, w, snap, { total: 17 * MIN, workers: [worker('rv')], seen: { absorbed: [], pending: new Map() }, from: W });
  assert.deepStrictEqual(at10(out), [4 * MIN, 8 * MIN, 16 * MIN], 'no second time wake, then the reminders');
});

test('a step held on E_NOT_NOW and retaken every pass (its at follows the clock) still gets its reminders', () => {
  const held = (cl) => ({ seq: 5, run_id: RUN, step: 'integrate', task_id: 'X', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder bX, busy with task Y, waiting since 5; the claim is reopened and the step retaken once it is free', at: cl.t, finished_at: cl.t });
  const c = clock(); c.tick(10000);
  const out = drive(c, mk(c), (cl) => ({ ...stalled(), steps: [held(cl)] }), { total: 17 * MIN, from: W });
  assert.deepStrictEqual(at10(out), [130000, 4 * MIN, 8 * MIN, 16 * MIN]);
  assert.strictEqual(new Set(idsOf(out)).size, 4);
  assert.deepStrictEqual(RM.quietSince({ runId: RUN, tasks: [], steps: [{ ...held({ t: 99 }), run_id: RUN }, { seq: 6, run_id: RUN, step: 'a', outcome: 'started', at: 98 }, { seq: 7, run_id: RUN, step: 'b', outcome: 'done', at: 50, finished_at: 60 }] }), 60, 'only a finished step is a write');
});

test('rightly idle cases stay silent at every reminder time with reminders on', () => {
  const refuted = review('X'); refuted.state = 'released'; refuted.results = { ...rel(40), passed: false };
  const fix = T('F', { state: 'done', repairs: 'X', depends_on: ['X'], seq: 120, handoff: { by: 'bx', at: 50 }, results: rel(60) });
  const rows = {
    'no plan': base([T('N', { state: 'done', handoff: { by: 'bx', at: 1 }, results: rel(2) })]),
    'no tasks': base([]),
    'refuted and answered': base([done('X', { review: { state: 'holds', review_id: 'RX2' } }), { ...refuted, seq: 6 }, fix, { ...review('X'), id: 'RX2', seq: 130 }]),
  };
  for (const [name, snap] of Object.entries(rows)) {
    const c = clock(); c.tick(10000);
    assert.deepStrictEqual(drive(c, mk(c), snap, { total: 80 * MIN }), [], name);
  }
});

test('a move by a new waiting step row alone restarts the schedule: its own wake, then 4 and 8 minutes from the move', () => {
  const held = (cl) => ({ seq: 5, run_id: RUN, step: 'integrate', task_id: 'X', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder bX, busy with task Y, waiting since 5; the claim is reopened and the step retaken once it is free', at: cl.t, finished_at: cl.t });
  const c = clock(); c.tick(10000);
  const w = mk(c), seen = new Map();
  const first = drive(c, w, stalled(), { total: 20 * MIN, seen, from: W });
  assert.strictEqual(first.length, 4, 'the time wake, 4, 8 and 16 minutes');
  const m = c.t; // the first E_NOT_NOW skip is the only row that moves
  const next = drive(c, w, (cl) => ({ ...stalled(), steps: [held(cl)] }), { total: 9 * MIN, seen, from: m });
  assert.deepStrictEqual(at10(next), [2 * MIN, 4 * MIN, 8 * MIN], 'no reminder slot skipped');
  assert.strictEqual(new Set([...idsOf(first), ...idsOf(next)]).size, 7);
});

// ---- stall-remind-worker-quiet: A stall that begins with no row write (a worker gone silent, a turn ended with no hand-back): the ... ----
{
const RUN = 'r1', MIN = 60000, W = 1000000, LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'not_merged', into: null }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', policy: null, policy_rev: null, acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const lease = (h) => ({ id: `l-${h}`, holder: h, holder_role: 'worker', expired: false });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
const clock = (t0 = W) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
// Polls every 10 s. -> [{ min (from W), id (the wake's slot: '' the time wake, 'rN' a reminder, else its worker id), text }]
function drive(c, { total, snapAt, workersAt, seenAt = () => new Map(), w = null }) {
  w = w || createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: (p) => p === LIVE });
  const out = [], end = c.t + total;
  while (c.t <= end) {
    for (const wk of w.poll(seenAt(c.t), snapAt(c.t), workersAt(c.t))) out.push({ min: Math.round((c.t - W) / 1000) / 60, id: /^stall-time:/.test(wk.worker_id) ? wk.worker_id.split(':').slice(3).join(':') : wk.worker_id, wid: wk.worker_id, text: wk.text });
    c.tick(10000);
  }
  return out;
}
const assigned = () => base([T('A', { state: 'assigned', lease: lease('b1') })]);
// The mark as the run manager writes it (silent-worker.cjs): `silent_since` is the LAST EVENT's time, written at the first pid poll past the threshold;
// the row's `last_event_at` is refreshed about once a minute while the turn runs, so it may trail the stream by `lag`.
const silentAfter = (last, lag = 0) => (t) => [worker('b1', { mid_turn: 1, last_event_at: t < last ? t - (t % MIN) : last - lag, ...(t >= last + 5 * MIN + 5000 ? { silent_since: last } : {}) })];
const brief = (out) => out.map((o) => [Math.round(o.min * 100) / 100, o.id]);
const endsTurnAt = (last) => (t) => [worker('b1', t < last ? { mid_turn: 1, last_event_at: t } : { mid_turn: 0, last_event_at: last })];
const said = (o) => Number((/still stalled (\d+) min/.exec(o.text) || [])[1]);

test('a worker silent after 10 minutes of work: one time wake, then reminders 4 and 8 minutes into the silence, each saying those minutes', () => {
  const out = drive(clock(), { total: 25 * MIN, snapAt: assigned, workersAt: silentAfter(W + 10 * MIN) });
  assert.deepStrictEqual(out.map((o) => [o.min, o.id]), [[17, ''], [19, 'r1'], [23, 'r2']], JSON.stringify(out));
  assert.match(out[0].text, /^belay: stalled 120s/);
  assert.deepStrictEqual(out.slice(1).map(said), [4, 8], 'the minutes are counted from the silence, not from the last row write');
});

test('a silence is reminded from when the worker stopped counting as moving, whatever the row\'s last event trails by', () => {
  const lagged = drive(clock(), { total: 25 * MIN, snapAt: assigned, workersAt: silentAfter(W + 10 * MIN, 50000) });
  assert.deepStrictEqual(brief(lagged), [[16.17, ''], [19, 'r1'], [23, 'r2']], JSON.stringify(lagged));
  const early = drive(clock(), { total: 15 * MIN, snapAt: assigned, workersAt: silentAfter(W + MIN) });
  assert.deepStrictEqual(brief(early), [[8, ''], [10, 'r1'], [14, 'r2']], JSON.stringify(early));
  assert.deepStrictEqual(lagged.concat(early).filter((o) => o.id).map(said), [4, 8, 4, 8]);
});

test('a mid-turn worker with a stale stream and no silence mark (an open tool call) gets no reminder on the poll after the time wake', () => {
  const out = drive(clock(), { total: 25 * MIN, snapAt: assigned, workersAt: (t) => [worker('b1', { mid_turn: 1, last_event_at: Math.min(t, W + 10 * MIN) })] });
  assert.deepStrictEqual(brief(out), [[17, ''], [19, 'r1'], [23, 'r2']], JSON.stringify(out));
  assert.deepStrictEqual(out.slice(1).map(said), [4, 8]);
});

test('a Codex worker hung mid-turn is woken after its twenty minutes, then reminded 4 and 8 minutes later', () => {
  const out = drive(clock(), { total: 40 * MIN, snapAt: assigned, workersAt: (t) => [worker('b1', { substrate: 'codex', mid_turn: 1, last_event_at: Math.min(t, W + 10 * MIN) })] });
  assert.deepStrictEqual(brief(out), [[32, ''], [34, 'r1'], [38, 'r2']], JSON.stringify(out));
  assert.deepStrictEqual(out.slice(1).map(said), [4, 8]);
});

test('the run\'s silent_after_ms lever moves the silence\'s reminders with its wake', () => {
  const snapAt = () => ({ ...assigned(), run: { silent_after_ms: 2 * MIN } });
  const out = drive(clock(), { total: 22 * MIN, snapAt, workersAt: (t) => [worker('b1', { mid_turn: 1, last_event_at: Math.min(t, W + 10 * MIN) })] });
  assert.deepStrictEqual(brief(out), [[14, ''], [16, 'r1'], [20, 'r2']], JSON.stringify(out));
});

test('a watcher rebuilt mid-silence loses no reminder and repeats none', () => {
  const workersAt = silentAfter(W + 10 * MIN);
  const whole = drive(clock(), { total: 80 * MIN, snapAt: assigned, workersAt }).map((o) => o.wid);
  assert.strictEqual(new Set(whole).size, whole.length);
  assert.strictEqual(whole.length, 6, 'the time wake, then 4, 8, 16, 32 and 64 minutes after the worker stopped counting as moving');
  for (const R of [16, 18, 20, 25, 40]) {
    const sent = new Set(drive(clock(), { total: R * MIN - 10000, snapAt: assigned, workersAt }).map((o) => o.wid));
    const fresh = drive(clock(W + R * MIN), { total: 80 * MIN - R * MIN, snapAt: assigned, workersAt }).map((o) => o.wid).filter((id) => !sent.has(id));
    assert.deepStrictEqual(fresh, whole.filter((id) => !sent.has(id)), `rebuilt at ${R} min`);
  }
});

test('a worker that ends its turn after 10 minutes with no hand-back: no reminder on the poll after the time wake', () => {
  const out = drive(clock(), { total: 19 * MIN, snapAt: assigned, workersAt: endsTurnAt(W + 10 * MIN) });
  assert.deepStrictEqual(out.map((o) => [o.min, o.id]), [[12, ''], [14, 'r1'], [18, 'r2']], JSON.stringify(out));
  assert.deepStrictEqual(out.slice(1).map(said), [4, 8]);
});

test('a lease holder stopped, or its process gone, with no row write: the time wake at the same minute, then reminders counted from its last event', () => {
  const rows = {
    stopped: { state: 'stopped', pid_alive: false, mid_turn: 0 }, // worker_stop keeps the lease
    'pid gone, row still running': { pid_alive: false, mid_turn: 1 },
    'stopped, row still says mid-turn': { state: 'stopped', pid_alive: false, mid_turn: 1 },
  };
  for (const [name, over] of Object.entries(rows)) {
    const workersAt = (t) => [worker('b1', t < W + 10 * MIN ? { mid_turn: 1, last_event_at: t, written_at: t } : { ...over, last_event_at: W + 10 * MIN, written_at: W + 10 * MIN + 2000 })]; // the stop's own row write, after the last event
    const out = drive(clock(), { total: 19 * MIN, snapAt: assigned, workersAt });
    assert.deepStrictEqual(brief(out), [[12, ''], [14, 'r1'], [18, 'r2']], `${name}: ${JSON.stringify(out)}`);
    assert.match(out[0].text, /^belay: stalled 120s/, name);
    assert.deepStrictEqual(out.slice(1).map(said), [4, 8], name);
  }
  // a holder stopped long ago cannot postpone the first wake: it comes the threshold after the watcher first sees the quiet
  const old = drive(clock(W + 60 * MIN), { total: 3 * MIN, snapAt: assigned, workersAt: () => [worker('b1', { state: 'stopped', pid_alive: false, last_event_at: W + 10 * MIN, written_at: W + 10 * MIN })] });
  assert.strictEqual(old[0].min, 62);
  assert.strictEqual(old[0].id, 'r4', 'the first wake is the slot the 52 minutes of quiet have reached, and the only one');
  assert.strictEqual(old.length, 1, JSON.stringify(old));
});

test('a Codex worker that ends its turn with no hand-back (its row reads idle, its turn\'s process gone): no reminder on the poll after the time wake', () => {
  for (const alive of [false, true]) {
    const workersAt = (t) => [worker('b1', t < W + 10 * MIN ? { substrate: 'codex', mid_turn: 1, last_event_at: t } : { substrate: 'codex', state: 'idle', mid_turn: 0, pid_alive: alive, last_event_at: W + 10 * MIN })];
    const out = drive(clock(), { total: 19 * MIN, snapAt: assigned, workersAt });
    assert.deepStrictEqual(brief(out), [[12, ''], [14, 'r1'], [18, 'r2']], JSON.stringify(out));
    assert.deepStrictEqual(out.slice(1).map(said), [4, 8]);
  }
  const snap = { runId: RUN, tasks: [T('A', { written_at: 50, state: 'assigned', lease: lease('b1') })] };
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { substrate: 'codex', state: 'idle', pid_alive: false, last_event_at: 70 })]), 70);
});

test('after a hand-back wake, a quiet that begins later gets its reminder only after the threshold, with honest minutes', () => {
  let first = true;
  const out = drive(clock(), { total: 14 * MIN, snapAt: () => base([T('N', { policy: { build: null, review: { worker: 'rv' } } }), T('M', { state: 'assigned', lease: lease('b1') })]),
    workersAt: endsTurnAt(W + 5 * MIN), seenAt: () => { const s = { absorbed: first ? [{ worker_id: 'bx', task_ids: ['P'] }] : [], pending: new Map() }; first = false; return s; } });
  assert.strictEqual(out[0].wid, `stall:${RUN}`, 'the hand-back wake');
  assert.deepStrictEqual(out.slice(1).map((o) => [o.min, o.id, said(o)]), [[9, 'r1', 4], [13, 'r2', 8]], JSON.stringify(out));
});

test('a watcher rebuilt mid-stall still sends every reminder the first had not sent', () => {
  const snapAt = () => base([done('X'), review('X')]), workersAt = () => [worker('bx', { last_event_at: W - 30000 })];
  const c0 = clock(); c0.tick(10000);
  const whole = drive(c0, { total: 50 * MIN, snapAt, workersAt }).map((o) => o.wid);
  assert.strictEqual(whole.length, 5, 'the time wake, 4, 8, 16 and 32 minutes');
  for (const R of [5, 7.5, 15]) {
    const c1 = clock(); c1.tick(10000);
    const sent = new Set(drive(c1, { total: R * MIN - 20000, snapAt, workersAt }).map((o) => o.wid));
    const fresh = drive(clock(W + R * MIN), { total: 50 * MIN - R * MIN, snapAt, workersAt }).map((o) => o.wid).filter((id) => !sent.has(id));
    assert.deepStrictEqual(fresh, whole.filter((id) => !sent.has(id)), `rebuilt at ${R} min: no reminder lost`);
  }
});

test('healthy: three builders and a reviewer mid-turn for 10, 60 and 180 minutes with no row write raise nothing', () => {
  const tasks = ['A', 'B', 'C'].map((id, i) => T(id, { state: 'assigned', lease: lease(`b${i + 1}`) })).concat(['D', 'E', 'F', 'G', 'H', 'I', 'J'].map((id) => T(id, { depends_on: ['A'] })), [T('RX', { state: 'assigned', policy: null, acceptance: { verdict: true }, lease: lease('rv') })]);
  for (const total of [10 * MIN, 60 * MIN, 180 * MIN]) {
    const out = drive(clock(), { total, snapAt: () => base(tasks), workersAt: (t) => ['b1', 'b2', 'b3', 'rv'].map((id) => worker(id, { mid_turn: 1, last_event_at: t - (t % MIN) })) }); // the row is refreshed once a minute
    assert.deepStrictEqual(out, [], `${total / MIN} min`);
  }
});

test('quietSince counts a worker of the run by its silence mark, else its last event, never its row write', () => {
  const snap = { runId: RUN, tasks: [T('A', { written_at: 50, state: 'assigned', lease: lease('b1') })] };
  assert.strictEqual(RM.quietSince(snap), 50);
  assert.strictEqual(RM.quietSince(snap, [worker('orch', { last_event_at: 70 })]), 50, 'a row that holds no worker lease of the run');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { state: 'stopped', pid_alive: false, last_event_at: 70, written_at: 80 })]), 70, 'a stopped lease holder: its last event');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { pid_alive: false, mid_turn: 1, last_event_at: 70, written_at: 80 })]), 70, 'a running row whose process is gone: no bound added');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { state: 'stopped', pid_alive: false, last_event_at: 999, written_at: 80 })]), 80, 'an ended process has no event after its row was written');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { state: 'stopped', pid_alive: false, last_event_at: 70 })]), 50, 'no write time to bound it: not counted');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { state: 'dead', pid_alive: false, last_event_at: 70 })]), 50, 'a dead row');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { last_event_at: 70, written_at: 999 })]), 70);
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { run_id: 'other', last_event_at: 70 })]), 50);
});

test('quietSince counts a mid-turn worker from when it stops counting as moving: its last event plus the silent bound', () => {
  const snap = { runId: RUN, tasks: [T('A', { written_at: 50, state: 'assigned', lease: lease('b1') })] };
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { mid_turn: 1, last_event_at: 70 })]), 70 + 5 * MIN);
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { mid_turn: 1, last_event_at: 95, silent_since: 90 })]), 90 + 5 * MIN, 'the mark is the last event\'s time');
  assert.strictEqual(RM.quietSince({ ...snap, run: { silent_after_ms: 1000 } }, [worker('b1', { mid_turn: 1, last_event_at: 70 })]), 1070, 'the run\'s lever');
  assert.strictEqual(RM.quietSince(snap, [worker('b1', { substrate: 'codex', mid_turn: 1, last_event_at: 70 })]), 70 + 20 * MIN);
  assert.strictEqual(RM.quietSince({ ...snap, run: { silent_after_ms: 30 * MIN } }, [worker('b1', { substrate: 'codex', mid_turn: 1, last_event_at: 70 })]), 70 + 30 * MIN);
});
}
