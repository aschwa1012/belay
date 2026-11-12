'use strict';
// fix-from-review-worker.test.cjs — task.fixFromReview with worker_id writes the fix and its lease in ONE transaction, under task.assign's own checks. No other call, and no plan pass in the
// other process, can ever see the fix open and unleased; a refused check writes nothing and names the remedy; a fix already standing and unleased is leased in one write, and one another worker
// holds is refused naming the holder. Real core against a sandbox store.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const PS = require('../../src/core/policy-stamp.cjs');

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

let dir, orch;
const closers = [];
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 9, fix_hard_cap: 20, fix_hard_cap_source: 'run spec' });
});
after(async () => {
  PS.setHooksForTest(null);
  for (const c of closers) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

let k = 0;
const live = (id, over = {}) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), ...over });
async function handBack(taskId, result) {
  const id = `hb-${++k}`;
  await live(id);
  const w = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false });
  closers.push(w);
  const a = await orch.task.assign({ task_id: taskId, worker_id: id });
  return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
}
async function refutedWork(label) {
  const w = await orch.task.create({ spec: `work ${label}`, acceptance: PASS });
  await handBack(w.id, { branch: 'b' });
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id, worktree: dir })).state, 'done');
  const r = await orch.task.create({ spec: `review ${label}`, depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'n' }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  return { work: w, review: r };
}
const fixesOf = async (workId) => (await orch.task.list({})).tasks.filter((t) => t.repairs === workId);

test('with a worker_id the fix is written leased, in one answer: state assigned, the lease the worker\'s', async () => {
  const { work, review } = await refutedWork('a');
  await live('taker-a');
  const got = await orch.task.fixFromReview({ review_id: review.id, worker_id: 'taker-a' });
  assert.strictEqual(got.state, 'assigned');
  assert.strictEqual(got.assigned.worker_id, 'taker-a');
  assert.strictEqual(got.assigned.new_lease.holder, 'taker-a');
  const fixes = await fixesOf(work.id);
  assert.strictEqual(fixes.length, 1);
  assert.strictEqual(fixes[0].lease.holder, 'taker-a');
});

test('the fix is never visible open and unleased: from another connection it does not exist until it exists leased', async () => {
  const { work, review } = await refutedWork('b');
  await live('taker-b');
  const file = path.join(dir, 'memory.db');
  const seen = [];
  PS.setHooksForTest({ sync: (point) => {
    if (point !== 'fix.rowWritten') return;
    const other = new DatabaseSync(file, { readOnly: true }); // what the plan\'s process sees: only what is committed
    try { seen.push(other.prepare('SELECT COUNT(*) AS n FROM task WHERE repairs = ?').get(work.id).n); } finally { other.close(); }
  } });
  try { await orch.task.fixFromReview({ review_id: review.id, worker_id: 'taker-b' }); } finally { PS.setHooksForTest(null); }
  assert.deepStrictEqual(seen, [0], 'with the row written and the lease not yet, nothing is committed: no reader sees the fix');
  const other = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = other.prepare('SELECT state FROM task WHERE repairs = ? ORDER BY seq').all(work.id).map((r) => r.state);
    assert.strictEqual(rows[rows.length - 1], 'assigned');
    assert.strictEqual(other.prepare('SELECT holder FROM lease WHERE task_id IN (SELECT id FROM task WHERE repairs = ?) ORDER BY seq DESC').get(work.id).holder, 'taker-b', 'and the first commit already carries the lease');
  } finally { other.close(); }
});

test('a check that fails writes nothing and names the remedy: a worker that is not live, then one in a state that cannot take a task', async () => {
  const { work, review } = await refutedWork('c');
  await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: 'nobody-here' }), (e) => {
    assert.strictEqual(e.code, 'E_WORKER_NOT_LIVE');
    assert.match(e.message, /nothing was written/);
    assert.match(e.message, /leave worker_id out and the plan assigns the fix/);
    return true;
  });
  await live('stopped-c', { state: 'stopped' });
  await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: 'stopped-c' }), (e) => e.code === 'E_WORKER_NOT_LIVE' && /nothing was written/.test(e.message));
  assert.deepStrictEqual(await fixesOf(work.id), [], 'no fix row exists');
  const fine = await orch.task.fixFromReview({ review_id: review.id });
  assert.strictEqual(fine.state, 'open', 'and the review is still answerable: a fix without a worker is open');
});

test('a fix already standing and unleased is leased to the named worker in one write; held by that worker it is answered as it is; held by another it is refused naming the holder', async () => {
  const { work, review } = await refutedWork('d');
  const standing = await orch.task.fixFromReview({ review_id: review.id });
  assert.strictEqual(standing.state, 'open');
  await live('taker-d'); await live('other-d');
  const leased = await orch.task.fixFromReview({ review_id: review.id, worker_id: 'taker-d' });
  assert.strictEqual(leased.existing, true);
  assert.strictEqual(leased.id, standing.id);
  assert.strictEqual(leased.assigned.new_lease.holder, 'taker-d');
  const again = await orch.task.fixFromReview({ review_id: review.id, worker_id: 'taker-d' });
  assert.strictEqual(again.assigned.new_lease.holder, 'taker-d');
  await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: 'other-d' }), (e) => {
    assert.match(e.message, /worker taker-d holds it/);
    assert.match(e.message, /task_assign it to other-d to move it/);
    assert.strictEqual(e.detail.holder, 'taker-d');
    return true;
  });
  assert.strictEqual((await fixesOf(work.id)).length, 1, 'one fix throughout');
});

test('a policy step names no worker for a fix, and worker_id must be a string', async () => {
  const { review } = await refutedWork('e');
  await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: '' }), (e) => e.code === 'E_ARGS');
  await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: 7 }), (e) => e.code === 'E_ARGS');
});

test('a refusal of the fix itself keeps its own message: at the hard cap the error is the cap\'s, not the worker remedy', async () => {
  const { work, review } = await refutedWork('f');
  await live('taker-f');
  await orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: 0, fix_hard_cap_source: 'run spec' });
  try {
    await assert.rejects(orch.task.fixFromReview({ review_id: review.id, worker_id: 'taker-f' }), (e) => {
      assert.strictEqual(e.code, 'E_FIX_ROUNDS');
      assert.match(e.message, /fix_hard_cap is 0/);
      assert.match(e.message, /nothing was written/);
      assert.strictEqual((e.message.match(/nothing was written/g) || []).length, 1, e.message);
      assert.doesNotMatch(e.message, /name a live worker/, 'the worker remedy belongs to the grant\'s refusals only');
      return true;
    });
    assert.deepStrictEqual(await fixesOf(work.id), []);
  } finally { await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 9, fix_hard_cap: 20, fix_hard_cap_source: 'run spec' }); }
});
