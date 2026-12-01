'use strict';
require('../helpers/tmp.cjs');
// A stall that begins with no row write (a worker gone silent, a turn ended with no hand-back): the reminders count the quiet from the worker's last
// motion, so no reminder follows the time wake on the next poll and none overstates the minutes; after a hand-back wake a reminder waits the threshold;
// a watcher rebuilt mid-stall still sends every reminder not yet delivered; a healthy run raises nothing. Through the injected clock.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const RM = require('../../src/run/stall-remind.cjs');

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
  assert.strictEqual(whole.length, 5, 'the time wake, then 4, 8, 16 and 46 minutes after the worker stopped counting as moving');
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
  assert.strictEqual(whole.length, 5, 'the time wake, 4, 8, 16 and 46 minutes');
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
