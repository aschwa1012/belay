'use strict';
require('../helpers/tmp.cjs');
// stall-wake-first-slot.test.cjs - the first wake of a stall takes the reminder slot the store's span has already reached, so a stall seen
// late (a watcher over rows written long ago, a host that slept) is told once, not twice. Injected clock, rows as the run manager writes them.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const RM = require('../../src/run/stall-remind.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const RUN = 'r1';
const MIN = 60000;
const W = 1000000;
const LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'merged', id: `i-${id}`, passed: true }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const base = (tasks) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } });
const stalled = (seq = 100, at = W) => base([done('X', { seq, written_at: at, integration: { state: 'not_merged', into: null } }), review('X')]);
const clock = (t0) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (c) => createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: (p) => p === LIVE });
// Polls every 10 s for `total` ms. -> [{ at: ms since the first poll, wake }]
function drive(c, w, snap, total, seen = new Map()) {
  const out = [], from = c.t, end = c.t + total;
  while (c.t <= end) { for (const wake of w.poll(seen, snap, [worker('bx')])) out.push({ at: c.t - from, wake }); c.tick(10000); }
  return out;
}
const ids = (out) => out.map((o) => wakeId(RUN, o.wake));

test('a stall first seen with the slot already high gives one wake at the threshold, the next after a full interval', () => {
  // The rows were written 16 min + 3 x 30 min - 110 s before the first poll, so at the threshold the span the store shows is 10 s into slot 6.
  const age = 16 * MIN + 3 * 30 * MIN - 110000; // the first wake lands 10 s past a slot boundary
  const c = clock(W + age), w = mk(c);
  const out = drive(c, w, stalled(), 40 * MIN);
  const slot = RM.indexOf(age + 120000);
  assert.strictEqual(slot, 6);
  assert.strictEqual(out.length, 2, out.map((o) => `${o.at}: ${o.wake.text}`).join('\n'));
  assert.ok(out[0].at >= 120000 && out[0].at < 130000, `first wake at the threshold, got ${out[0].at}`);
  assert.match(ids(out)[0], new RegExp(`:r${slot}:stalled`), 'the first wake is the reached slot, not a time wake followed by it');
  assert.match(out[0].wake.text, /^belay: reminder, still stalled 1 h 4\d min on the same state/);
  assert.match(ids(out)[1], new RegExp(`:r${slot + 1}:stalled`));
  assert.ok(out[1].at - out[0].at >= 29 * MIN, `the next reminder a full interval later, got ${out[1].at - out[0].at}`);
});

test('a watcher over rows a day old (a host that slept) sends one wake in the first minutes, never two', () => {
  const c = clock(W + 47 * 60 * MIN), w = mk(c);
  const out = drive(c, w, stalled(), 10 * MIN);
  assert.strictEqual(out.length, 1, out.map((o) => `${o.at}: ${o.wake.text}`).join('\n'));
  assert.match(ids(out)[0], /:r\d+:stalled/);
});

test('a normal stall keeps its first wake at the threshold and each reminder at its time', () => {
  const c = clock(W + 10000);
  const out = drive(c, mk(c), stalled(), 80 * MIN);
  const at10 = out.map((o) => Math.round((o.at + 10000) / 10000) * 10000);
  assert.deepStrictEqual(at10, [130000, 4 * MIN, 8 * MIN, 16 * MIN, 46 * MIN, 76 * MIN]);
  assert.match(out[0].wake.text, /^belay: stalled \d+s/);
  assert.ok(!/:r\d+:stalled/.test(ids(out)[0]), 'the first wake of a stall seen as it began is the time wake');
  assert.strictEqual(new Set(ids(out)).size, out.length);
});

test('a stall that clears and a new one that begins later each get their own first wake', () => {
  const c = clock(W + 10000), w = mk(c), seen = new Map();
  const first = drive(c, w, stalled(), 3 * MIN, seen);
  assert.strictEqual(first.length, 1);
  const m = c.t; // the run moves: a row is rewritten, then it goes quiet again
  const second = drive(c, w, stalled(101, m), 3 * MIN, seen);
  assert.strictEqual(second.length, 1, second.map((o) => o.wake.text).join('\n'));
  assert.ok(second[0].at >= 120000 && second[0].at < 130000);
  assert.notStrictEqual(ids(first)[0], ids(second)[0]);
  // and a third after the second ended: a changed row starts the span afresh, so it is its own stall with its own plain first wake
  c.tick(50 * MIN);
  const third = drive(c, w, stalled(102, c.t - 40 * MIN), 3 * MIN, seen);
  assert.strictEqual(third.length, 1, third.map((o) => o.wake.text).join('\n'));
  assert.notStrictEqual(ids(third)[0], ids(second)[0]);
});
