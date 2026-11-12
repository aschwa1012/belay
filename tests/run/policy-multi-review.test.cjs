'use strict';
require('../helpers/tmp.cjs');
// policy-multi-review.test.cjs — a queue behind one worker is named only while its step could still be taken, and is found in a long log; retire never
// stops a worker a pause holds, and keeps the pass when a worker read fails. The core is the scripted stand-in of policy-multi-env.cjs.

const test = require('node:test');
const assert = require('node:assert');
const { due } = require('../../src/run/policy-exec.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { RUN, PLAN, task, rel, by, review, work, refuted, holds, idle, store } = require('./policy-multi-env.cjs');

const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);

// ---- a queue is named only while its step could still be taken, and is found in a long log ----

const PLANB = { build: { worker: 'b1' } };
const waitingBuild = () => {
  const W = task('W', { state: 'open', policy: PLANB, policy_rev: 1 });
  const s = store({ tasks: [W], workers: [{ id: 'b1', state: 'paused', paused_by: 'operator:1', substrate: 'claude-code', pid_alive: false }, idle('rv')] });
  return { W, s };
};
const old = (s, min) => { for (const r of s.rows) r.error = r.error.replace(/waiting since \d+/, `waiting since ${Date.now() - min * 60000}`); };

test('a queue is named while its step is due, and the notice and the count are gone once the waiting task is cancelled, its plan loses the step, or the step is taken', async () => {
  const QN = require('../../src/run/queue-notice.cjs');
  const { W, s } = waitingBuild();
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['build', 'W', 'skipped']]);
  old(s, 31);
  const stillFor = () => QN.stillDue(due({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows }));
  const now = Date.now();
  assert.strictEqual(QN.queued(s.rows, now, undefined, stillFor()).length, 1, 'due: named');
  assert.strictEqual(QN.behind(s.rows, 'b1', stillFor()), 1);
  W.state = 'cancelled';
  await e.tick();
  assert.strictEqual(s.rows[0].outcome, 'skipped', 'the wait row itself stays');
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'cancelled: not named');
  assert.strictEqual(QN.behind(s.rows, 'b1', stillFor()), 0);
  W.state = 'open'; W.policy = { review: { worker: 'rv' } }; // amended: the plan no longer has a build step
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'amended: not named');
  W.policy = PLANB;
  assert.strictEqual(QN.queued(s.rows, now, undefined, stillFor()).length, 1, 'due again: named again');
  Object.assign(s.workers[0], { state: 'idle', pid_alive: true, paused_by: null });
  assert.deepStrictEqual(pairs(await e.tick()), [['build', 'W', 'done']]);
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'taken: gone');
});

test('belay notices reads the whole step log: a queue whose wait row is far older than the newest 500 rows is still named, and a cancelled task clears it', async () => {
  const { queueFor } = require('../../src/cli/cmd-notices.cjs');
  const { W, s } = waitingBuild();
  await s.exec().tick();
  old(s, 45);
  const wait = s.rows[0];
  const filler = Array.from({ length: 2600 }, (_, i) => ({ seq: i + 2, run_id: RUN, task_id: `f${i}`, step: 'build', trigger_table: 'task', trigger_id: `f${i}`, trigger_seq: 0, outcome: 'done', row_ref: 'task:x' }));
  const rows = [wait, ...filler];
  const core = {
    policy: { list: async (a) => ({ rows: a.seqs ? rows.filter((r) => a.seqs.includes(r.seq)) : rows.filter((r) => r.seq > (a.since_seq || 0)).slice(0, a.limit || 500) }) },
    integration: { list: async () => ({ integrations: [] }) },
  };
  const run = { id: RUN, ended_at: null, paused_at: null };
  const ev = await queueFor(core, run, s.tasks);
  assert.deepStrictEqual(ev.map((x) => [x.kind, x.worker_id, x.steps]), [['step_queued', 'b1', 1]], 'found at seq 1 of 2,601 rows');
  W.state = 'cancelled';
  assert.deepStrictEqual(await queueFor(core, run, s.tasks), [], 'cancelled: gone');
  W.state = 'open';
  assert.deepStrictEqual(await queueFor(core, { ...run, ended_at: 1 }, s.tasks), [], 'an ended run: gone');
});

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
