'use strict';
require('../helpers/tmp.cjs');
// A step retaken forever on an E_NOT_NOW that is not a busy, tree-held or unheld wait ("the tree of X is not clear",
// policy-steps-run.cjs:350) reads `started` only while a retake runs. A poll that lands inside one retake must not reset the stall clock.
// Polls every 2 s (the executor's tick); one poll in 20 sees the retake. Expected: a wake naming the owed open task within 5 minutes.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const LIVE = 4242;
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, ...over });
const tasks = [T('N'), T('X', { state: 'done', handoff: { by: 'b', at: 1 }, results: { trigger: 'release', evaluated_at: 2, executable: true, passed: true, checks: [] } })];
function drive(waitText, mins = 30) {
  const c = { t: 1000000 }, t0 = c.t, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false }), out = [];
  for (let i = 0; c.t - t0 <= mins * 60000; i++, c.t += 2000) {
    const row = { seq: 7, run_id: RUN, step: 'follow_up', task_id: 'X', trigger_table: 'task', trigger_id: 'X', trigger_seq: 100, policy_rev: 1,
      ...(i % 20 === 0 ? { outcome: 'started', error: null, retake_of: waitText, at: c.t, claimant_pid: LIVE, finished_at: null } : { outcome: 'skipped', error: waitText, retake_of: waitText, at: c.t - 50, claimant_pid: LIVE, finished_at: c.t - 40 }) };
    for (const e of w.poll(new Map(), { runId: RUN, tasks, integrations: [], steps: [row], failures: [] }, [])) out.push({ min: (c.t - t0) / 60000, text: e.text });
  }
  return out;
}

test('control: the same alternation on a busy-worker wait wakes (a retake of a wait is told from a first take)', () => {
  const out = drive('E_NOT_NOW: waiting for builder b1, busy with task Q, waiting since 5; the claim is reopened and the step retaken once it is free');
  assert.ok(out.length >= 1 && out[0].min <= 5, JSON.stringify(out));
});

test('a retake of "the tree of X is not clear" seen on 1 poll in 20 must not keep the run "moving": a wake within 5 minutes', () => {
  const out = drive('E_NOT_NOW: the tree of X is not clear (a branch on it can still merge); the claim is reopened and the step retaken once it is');
  assert.ok(out.length >= 1 && out[0].min <= 5, `expected a wake within 5 min, got ${JSON.stringify(out)}`);
});
