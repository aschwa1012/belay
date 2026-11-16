'use strict';
require('../helpers/tmp.cjs');
// A Codex worker mid-turn running one command (a Codex turn writes no event between a command's
// item.started and its item.completed) holds an assigned task. Expected: no stall wake while the command runs, for a command as long as a check
// run may take (540 s) and for the twenty minutes the stall-moving.cjs header and the decision record state.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const LIVE = 4242;
const A = { id: 'A', seq: 100, run_id: RUN, state: 'assigned', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: { id: 'l', holder: 'cx', holder_role: 'worker', expired: false }, review: null, integration: null };
const snap = { runId: RUN, tasks: [A], integrations: [], steps: [], failures: [] };
// One command from t0 for `mins` minutes, then its completion event and the turn goes on streaming. -> the wakes over mins + 2 minutes.
function run(mins) {
  const c = { t: 1000000 }, t0 = c.t, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false }), out = [];
  for (; c.t - t0 <= (mins + 2) * 60000; c.t += 10000) {
    const last = c.t - t0 < mins * 60000 ? t0 : c.t;
    out.push(...w.poll(new Map(), snap, [{ id: 'cx', run_id: RUN, substrate: 'codex', state: 'running', turns: 0, mid_turn: 1, pid: LIVE, pid_alive: true, last_event_at: last }]));
  }
  return out;
}

test('a 6-minute command does not wake (the 5 min bound plus the 2 min threshold is 7 min)', () => {
  assert.deepStrictEqual(run(6).map((o) => o.text), []);
});

test('a 9-minute command (the 540 s a check run may take) gets no "cause unknown" wake', () => {
  assert.deepStrictEqual(run(9).map((o) => o.text), []);
});

test('a 19-minute command, inside the twenty minutes the header comment and amd 39 state, gets no wake', () => {
  assert.deepStrictEqual(run(19).map((o) => o.text), []);
});
