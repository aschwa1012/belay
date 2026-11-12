'use strict';
require('../helpers/tmp.cjs');
// policy-multi-review.test.cjs — retire never stops a worker a pause holds, and keeps the pass when a worker read fails.
// The core is the scripted stand-in of policy-multi-env.cjs.

const test = require('node:test');
const assert = require('node:assert');
const { due } = require('../../src/run/policy-exec.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { RUN, PLAN, task, rel, by, review, work, refuted, holds, idle, store } = require('./policy-multi-env.cjs');

const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);

// ---- retire never stops a worker a pause holds ----

test('retire skips a paused worker (the orchestrator\'s own pause included) and stops it after the resume', async () => {
  const stops = [];
  const W = work('W', null, { handoff: by('b1'), policy: { review: { spawn: { agent_type: 'reviewer' } }, integrate: 'on_hold' }, worktree: { path: 'C:/wt/W' }, results: rel() });
  const s = store({ tasks: [W], workers: [idle('b1')] });
  s.script.create = (a) => { const t = task('RR1', { state: 'open', depends_on: [a.depends_on[0]], acceptance: { verdict: true }, policy_made: true }); s.tasks.push(t); return { id: 'RR1', seq: t.seq }; };
  const x = s.exec({ stopWorker: async (id) => { stops.push(id); }, spawnFor: () => async (a) => { const t = s.tasks.find((y) => y.id === 'RR1'); t.lease = { id: 'L9', holder: a.worker_id, expired: false }; t.state = 'assigned'; s.workers.push({ id: a.worker_id, state: 'idle', substrate: 'claude-code', pid_alive: true }); return { id: a.worker_id }; } });
  const first = await x.tick();
  assert.deepStrictEqual(first.steps.map((y) => [y.step, y.outcome]), [['review', 'done']], JSON.stringify(first.steps));
  const rev = s.workers.find((w) => w.id !== 'b1' && w.id !== 'rv');
  // The review is done and the work is on the branch; the reviewer holds nothing now. The orchestrator pauses it.
  s.tasks.find((y) => y.id === 'RR1').lease = null; s.tasks.find((y) => y.id === 'RR1').state = 'done';
  W.integration = { state: 'merged', passed: true };
  Object.assign(rev, { state: 'paused', paused_by: 'orchestrator:7', pid_alive: false });
  await x.tick();
  assert.deepStrictEqual(stops, [], 'a paused worker is not stopped (a queued round would revive it and lift the pause)');
  Object.assign(rev, { state: 'idle', paused_by: null, pid_alive: true });
  await x.tick();
  assert.deepStrictEqual(stops, [rev.id], 'resumed: retired as before, once');
  await x.tick();
  assert.deepStrictEqual(stops, [rev.id]);
});

test('retire: a worker.list that fails when the reviewer is about to be stopped stops nobody this pass, keeps the pass steps, and retries on the next pass', async () => {
  const stops = [], logs = [];
  const W = work('W', null, { handoff: by('b1'), policy: { review: { spawn: { agent_type: 'reviewer' } }, integrate: 'on_hold' }, worktree: { path: 'C:/wt/W' }, results: rel() });
  const s = store({ tasks: [W], workers: [idle('b1')] });
  s.script.create = (a) => { const t = task('RR1', { state: 'open', depends_on: [a.depends_on[0]], acceptance: { verdict: true }, policy_made: true }); s.tasks.push(t); return { id: 'RR1', seq: t.seq }; };
  const x = s.exec({ log: (m) => logs.push(m), stopWorker: async (id) => { stops.push(id); }, spawnFor: () => async (a) => { const t = s.tasks.find((y) => y.id === 'RR1'); t.lease = { id: 'L9', holder: a.worker_id, expired: false }; t.state = 'assigned'; s.workers.push({ id: a.worker_id, state: 'idle', substrate: 'claude-code', pid_alive: true }); return { id: a.worker_id }; } });
  await x.tick();
  const rr = s.tasks.find((y) => y.id === 'RR1'); rr.lease = null; rr.state = 'done';
  W.integration = { state: 'merged', passed: true };
  const list = s.core.worker.list;
  s.core.worker.list = async () => { throw new Error('store busy'); };
  const out = await x.tick(); // does not throw out of the pass
  assert.ok(out && Array.isArray(out.steps), 'the pass returned its result');
  assert.deepStrictEqual(stops, [], 'a failed read means do not stop it now');
  assert.ok(logs.some((l) => /policy retire .*store busy/.test(l)), 'logged as the other retire failures are');
  s.core.worker.list = list;
  await x.tick();
  assert.strictEqual(stops.length, 1, 'retried on the next pass, once');
});
