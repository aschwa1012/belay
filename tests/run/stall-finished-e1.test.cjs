'use strict';
require('../helpers/tmp.cjs');
// A run the done wake calls done, whose only halt is an E1 on finished work (PW.finishedE1), must get no stall wake and no reminders:
// zero stall wakes over 40 minutes, and atClose holds nothing. An E1 the done wake does not count finished (a missing review) is still named.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' }; // no re_review
const rel = (at, passed = true) => ({ trigger: 'release', evaluated_at: at, executable: true, passed, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'done', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, acceptance: { commands: [] }, ...over });
// X held by RX and merged; the orchestrator then made fix F by hand (repairs X), evaluated it and merged it by hand, no review of F (DS.handMergedFix).
const X = T('X', { seq: 40, policy: PLAN, policy_rev: 1, handoff: { by: 'b1', at: 1 }, results: rel(2), review: { state: 'pending', review_id: 'RX', unreviewed_fix: 'F' }, integration: { state: 'merged', id: 'i1', passed: true } });
const RX = T('RX', { seq: 41, acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const F = T('F', { seq: 60, repairs: 'X', depends_on: ['X'], handoff: { by: 'b1', at: 50 }, results: rel(55), integration: { state: 'merged', id: 'i2', passed: true } });
const I = (id, seq) => ({ id, seq, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: `${id}0123456789abcdef`, task_ids: [] });
const snap = { runId: RUN, tasks: [X, RX, F], integrations: [I('i1', 30), I('i2', 70)], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } };
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };

test('precondition: doneOf calls the run done, with the E1 on finished work counted as halted_finished', () => {
  const ex = PW.derive(snap);
  assert.ok(ex.some((e) => e.exception === 'E1' && e.task_id === 'X' && e.field === 're_review'), `derive: ${JSON.stringify(ex.map((e) => [e.exception, e.task_id, e.field]))}`);
  const d = doneOf(snap, ex);
  assert.ok(d, 'the run is done by the done wake');
  assert.ok(d.summary.halted_finished >= 1, JSON.stringify(d.summary.halted_finished));
});

test('the same done run gets no stall wake over 40 minutes, and the headless close is not held', async () => {
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 40 * 60000) { out.push(...w.poll(seen, snap, workers)); c.tick(10000); }
  const close = await createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }).atClose(snap, workers);
  assert.deepStrictEqual({ wakes: out.map((o) => `${o.worker_id.replace(/:[0-9a-f]{16}/, ':<h>')} ${o.text}`), close: close && close.text }, { wakes: [], close: null });
});

test('an open task depending on the work with a finished E1 is still named by the stall wake', () => {
  const D = T('D', { seq: 90, state: 'open', depends_on: ['X'], acceptance: { commands: [] } });
  const s3 = { ...snap, tasks: [X, RX, F, D] };
  assert.strictEqual(doneOf(s3), null, 'the run is not done with D open');
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 10 * 60000) { out.push(...w.poll(seen, s3, workers)); c.tick(10000); }
  assert.ok(out.length >= 1, "none"); for (const o of out) { assert.match(o.text, /open or handed back[^;]*D/); assert.doesNotMatch(o.text, /E1/); }
});

test('an open second fix of the work with a finished E1 keeps that halt: the stall wake still names it', () => {
  const F2 = T('F2', { seq: 95, state: 'open', repairs: 'X', depends_on: ['X'], acceptance: { commands: [] } });
  const s4 = { ...snap, tasks: [X, RX, F, F2] };
  assert.strictEqual(doneOf(s4), null, 'the run is not done with F2 open');
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 10 * 60000) { out.push(...w.poll(seen, s4, workers)); c.tick(10000); }
  assert.ok(out.length >= 1, 'a stall wake');
  for (const o of out) assert.match(o.text, /halted, unanswered[^;]*: X /);
});

test('an E1 on done work that the done wake does not count finished (work done with no review in its plan) is still named by the stall wake', () => {
  const P2 = { build: { worker: 'b1' }, integrate: 'on_hold' }; // no review step
  const Y = T('Y', { seq: 40, policy: P2, policy_rev: 1, handoff: { by: 'b1', at: 1 }, results: rel(2), integration: { state: 'merged', id: 'i1', passed: true } });
  const s2 = { runId: RUN, tasks: [Y], integrations: [I('i1', 30)], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } };
  const ex = PW.derive(s2);
  assert.ok(ex.some((e) => e.exception === 'E1' && e.task_id === 'Y' && ['review', 'integrate'].includes(e.field)), `derive: ${JSON.stringify(ex.map((e) => [e.exception, e.task_id, e.field]))}`);
  assert.strictEqual(PW.finishedE1(ex.find((e) => e.exception === 'E1'), Y), false);
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 10 * 60000) { out.push(...w.poll(seen, s2, workers)); c.tick(10000); }
  assert.ok(out.length >= 1 && out.every((o) => o.text.includes('Y') && /halted, unanswered/.test(o.text)), JSON.stringify(out.map((o) => o.text)));
});
