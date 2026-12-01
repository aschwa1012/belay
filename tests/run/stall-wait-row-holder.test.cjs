'use strict';
require('../helpers/tmp.cjs');
// A skipped busy-wait row that nothing will retake (its trigger task B was cancelled, so policy.list marks it final)
// must not exempt its holder's other assigned task A once that holder is stopped. Expected: at least one wake naming A within 30 minutes.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const drive = (snap, workers, total = 30 * 60000, step = 10000) => {
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  while (c.t - t0 <= total) { out.push(...w.poll(seen, snap, workers)); c.tick(step); }
  return out;
};
const A = T('A', { state: 'assigned', seq: 120, lease: { id: 'l-b1', holder: 'b1', holder_role: 'worker', expired: true } });
const B = T('B', { state: 'cancelled', seq: 130 });
const waitRow = (over = {}) => ({ seq: 5, run_id: RUN, step: 'build', task_id: 'B', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder b1, busy with task A, waiting since 5; the claim is reopened and the step retaken once it is free', trigger_table: 'task', trigger_id: 'B', trigger_seq: 1, policy_rev: 1, at: 90, finished_at: 100, ...over });
const base = (steps) => ({ runId: RUN, tasks: [A, B], integrations: [], steps, failures: [], rounds: { caps: { max: 2, hard: null } } });
const stopped = [{ id: 'b1', run_id: RUN, state: 'stopped', turns: 1, mid_turn: 0, pid: 1, pid_alive: false }];

test('control: without the stale wait row, a task assigned to a stopped holder wakes once, cause unknown', () => {
  const out = drive(base([]), stopped).filter((w, i) => i === 0 || !/^belay: reminder/.test(w.text));
  assert.strictEqual(out.length, 1, JSON.stringify(out.map((o) => o.text)));
  assert.match(out[0].text, /cause unknown: A \(assigned to b1, stopped\)/);
});

test('with a final (never retaken) busy-wait row naming b1, A assigned to stopped b1 must still wake within 30 min', () => {
  for (const [name, row] of Object.entries({ 'final as policy.list reports it': waitRow({ final: true }), 'no final flag': waitRow() })) {
    const out = drive(base([row]), stopped);
    assert.ok(out.length >= 1 && out.some((o) => o.task_ids.includes('A')), `${name}: expected a wake naming A, got ${JSON.stringify(out.map((o) => o.text))}`);
  }
});
