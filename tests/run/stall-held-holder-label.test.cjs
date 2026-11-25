'use strict';
require('../helpers/tmp.cjs');
// A step held on a not-now refusal behind a holder that is not mid-turn (idle, stopped, silent): the time wake says the wait is on the orchestrator,
// not on belay, and names the task that holder still holds. A holder really mid-turn raises nothing.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1', W = 1000000, LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const worker = (over = {}) => ({ id: 'b1', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const held = { seq: 5, run_id: RUN, step: 'build', task_id: 'B', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder b1, busy with task A, waiting since 5; the claim is reopened and the step retaken once it is free', trigger_table: 'task', trigger_id: 'B', trigger_seq: 1, policy_rev: 1, at: W, finished_at: W };
const snap = { runId: RUN, tasks: [T('A', { state: 'assigned', lease: { id: 'l', holder: 'b1', holder_role: 'worker', expired: false } }), T('B')], integrations: [], steps: [held], failures: [], rounds: { caps: { max: 2, hard: null } } };
function drive(workersAt, total = 5 * 60000) {
  const c = { t: W }, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE }), out = [];
  while (c.t <= W + total) { out.push(...w.poll(new Map(), snap, workersAt(c.t))); c.t += 10000; }
  return out;
}

// The holder may be between turns (idle, stopped) or mid-turn by its row with a stream gone quiet (silent, a Codex command past its bound): "not moving"
// is true of all of them, "not mid-turn" only of the first two.
test('a step held behind a holder that is not moving waits on you, and the wake names the holder\'s task', () => {
  const states = {
    idle: [() => [worker()]],
    stopped: [() => [worker({ state: 'stopped', pid_alive: false })]],
    silent: [(t) => [worker({ mid_turn: 1, last_event_at: W, ...(t >= W + 5 * 60000 + 5000 ? { silent_since: W } : {}) })], 9 * 60000],
    'codex in a long command': [() => [worker({ substrate: 'codex', mid_turn: 1, last_event_at: W })], 25 * 60000],
  };
  for (const [name, [at, total]] of Object.entries(states)) {
    const out = drive(at, total);
    assert.ok(out.length >= 1, `${name}: a wake`);
    for (const o of out) {
      assert.match(o.text, /step held on E_NOT_NOW \(waits on you: its holder is not moving\): build B \(b1 busy with A\)/, `${name}: ${o.text}`);
      assert.ok(!/not mid-turn/.test(o.text), `${name}: ${o.text}`);
      if (/silent|codex/.test(name)) assert.match(o.text, /no worker with a fresh stream/, `${name}: ${o.text}`);
      assert.ok(!/waits on belay/.test(o.text), `${name}: ${o.text}`);
      assert.ok(o.task_ids.includes('A') && o.task_ids.includes('B'), `${name}: ${JSON.stringify(o.task_ids)}`);
      assert.ok(Buffer.byteLength(o.text) <= PW.WAKE_TEXT_MAX);
    }
  }
});

test('a holder really mid-turn raises nothing', () => {
  assert.deepStrictEqual(drive((t) => [worker({ mid_turn: 1, last_event_at: t })]), []);
});
