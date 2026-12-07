'use strict';
require('../helpers/tmp.cjs');
// stall-plan-merge-long.test.cjs: a merge the plan makes may run its commands for the sum of their own timeouts, longer than the 30 minutes a
// merge row or an integrate step counts as moving from its last write. While the owner records one of its checks as running (the activity
// file) and that command is within its own timeout, the merge and its step still move the run, so the stall check does not wake the
// orchestrator over work in flight. Real watcher and readings, injected clock, pid check and activity: no sleep, no process.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1', MIN = 60000;
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const done = (id) => T(id, { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'not_merged', into: null } });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const idle = [{ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }, { id: 'rv', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const rows = (t0) => ({
  runId: RUN, tasks: [done('B'), review('B')], failures: [], rounds: { caps: { max: 2, hard: null } },
  integrations: [{ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: process.pid, written_at: t0, at: t0, into_branch: 'belay/integrate/r1' }],
  steps: [{ seq: 2, run_id: RUN, step: 'integrate', task_id: 'B', outcome: 'started', claimant_pid: process.pid, trigger_table: 'task', trigger_id: 'B', trigger_seq: 5, at: t0, policy_rev: 1 }],
});
const check = (over = {}) => ({ kind: 'integration_check', task_ids: ['B'], integration_id: 'i2', command: 'npm test', ms: 5 * MIN, last_seen_ms: 1000, ...over });

// The run is polled once a minute while one merge command runs; every poll sees the same rows.
function wakes(activity, minutes) {
  const c = { t: 10000000 }, t0 = c.t;
  const w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: () => true, activity: () => activity(c.t - t0), reminders: false });
  const out = [], seen = new Map();
  out.push(...w.poll(seen, rows(t0), idle));
  for (let i = 0; i < minutes; i += 1) { c.t += MIN; out.push(...w.poll(seen, rows(t0), idle)); }
  return out;
}

test('one merge command running 45 minutes under its own 60-minute timeout is moving the whole time: no stall wake', () => {
  assert.deepStrictEqual(wakes((age) => [check({ ms: age, since: 10000000, timeout_ms: 60 * MIN })], 45), []);
});

test('the same command past its own timeout stops proving movement, and the stall wake comes', () => {
  const out = wakes((age) => [check({ ms: age, since: 10000000, timeout_ms: 40 * MIN })], 45);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(out[0].event, 'stalled');
});
