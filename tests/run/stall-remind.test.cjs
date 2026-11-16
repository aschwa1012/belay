'use strict';
require('../helpers/tmp.cjs');
// stall-remind.test.cjs — the stall wake's reminders (stall-remind.cjs, stall-wake.cjs timed): while the state stays unchanged the orchestrator is woken again at 2 (the
// time wake), 4, 8 and 16 minutes of quiet and every 30 minutes after, each with its own id; the index comes from the rows' write times and the clock, so a rebuilt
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

test('the slots: none before 2 minutes, the time wake, then 4, 8, 16 minutes and every 30 minutes', () => {
  assert.strictEqual(RM.indexOf(2 * MIN - 1), -1);
  assert.deepStrictEqual([2, 3, 4, 7, 8, 15, 16, 45, 46, 75, 76].map((m) => RM.indexOf(m * MIN)), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5]);
});

test('an unchanged stall wakes at each reminder time, once, each with a new id, and never between', () => {
  const c = clock(); c.tick(10000);
  const out = drive(c, mk(c), stalled(), { total: 80 * MIN, from: W });
  assert.deepStrictEqual(at10(out), [130000, 4 * MIN, 8 * MIN, 16 * MIN, 46 * MIN, 76 * MIN]);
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
