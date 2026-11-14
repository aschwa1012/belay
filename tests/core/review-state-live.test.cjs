'use strict';
// review-state-live.test.cjs — which pending reviews keep a work from holding: those of any LIVE member of its chain (the work or a fix
// not cancelled), whenever they were made. Pins the set itself: a review of an intermediate fix counts while a later fix exists, and a
// review of a cancelled fix made before the latest decision does not. Real core against a sandbox store.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');

let dir, orch;
const workers = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
});

after(async () => {
  for (const c of workers.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

let k = 0;
async function handBack(taskId, result) {
  const id = `w-${++k}`;
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now() });
  const w = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false });
  workers.set(id, w);
  const a = await orch.task.assign({ task_id: taskId, worker_id: id });
  return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
}
async function doneWork(task) {
  await handBack(task.id, { branch: 'b' });
  assert.strictEqual((await orch.task.evaluate({ task_id: task.id, worktree: dir })).state, 'done');
}
const review = (task) => orch.task.create({ spec: `review ${task.id}`, depends_on: [task.id], acceptance: { verdict: true } });
async function say(r, v) {
  await handBack(r.id, { verdict: v, summary: 's', findings: v === 'holds' ? [] : [{ severity: 'blocking', clause: 'a', note: 'finding' }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
}
const stateOf = async (id) => { const r = (await orch.task.get({ task_id: id })).review; return { state: r.state, review_id: r.review_id, pending: r.panel && r.panel.pending }; };

test('a pending review of an intermediate fix keeps the work pending while a later fix is reviewed and holds', async () => {
  const x = await orch.task.create({ spec: 'work a', acceptance: PASS });
  await doneWork(x);
  const r1 = await review(x); await say(r1, 'refuted');
  const f1 = await orch.task.fixFromReview({ review_id: r1.id }); await doneWork(f1);
  const second = await review(f1);        // a second opinion on f1, never answered
  const refutes = await review(f1); await say(refutes, 'refuted');
  const f2 = await orch.task.fixFromReview({ review_id: refutes.id }); await doneWork(f2);
  const last = await review(f2); await say(last, 'holds');
  assert.deepStrictEqual(await stateOf(x.id), { state: 'pending', review_id: second.id, pending: [second.id] }, 'f1 is a live member of the chain, so its unanswered review counts');
  await orch.task.cancel({ task_id: second.id, reason: 'not wanted' });
  assert.deepStrictEqual(await stateOf(x.id), { state: 'holds', review_id: last.id, pending: undefined }, 'cancelled, it no longer counts');
});

test('a pending review of a cancelled fix, made before the latest decision, does not keep the work pending', async () => {
  const x = await orch.task.create({ spec: 'work b', acceptance: PASS });
  await doneWork(x);
  const r1 = await review(x); await say(r1, 'refuted');
  const f1 = await orch.task.fixFromReview({ review_id: r1.id });   // not finished: only an open fix can be cancelled
  const dead = await review(f1);          // pending, then its fix is cancelled
  await orch.task.cancel({ task_id: f1.id, reason: 'wrong way' });
  const f2 = await orch.task.fixFromReview({ review_id: r1.id }); await doneWork(f2);
  const last = await review(f2); await say(last, 'holds');
  const after = (await orch.task.get({ task_id: dead.id })).state;
  assert.notStrictEqual(after, 'cancelled', 'the review of the cancelled fix is left open: it is the case under test');
  assert.deepStrictEqual(await stateOf(x.id), { state: 'holds', review_id: last.id, pending: undefined });
});
