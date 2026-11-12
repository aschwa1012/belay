'use strict';
require('../helpers/tmp.cjs');
// fix-from-review-worker.test.cjs — the tool side of fix_from_review's worker_id. The core writes the fix and its lease in one transaction (tests/core/fix-from-review-worker.test.cjs); the tool
// passes worker_id through and only sends the worker its task. When the send fails the lease stands and the answer says so. Without a worker_id nothing is sent and nothing is assigned here.

const test = require('node:test');
const assert = require('node:assert');
const { createCompose } = require('../../src/mcp/compose.cjs');

function compose(over = {}, manager = null) {
  const calls = [];
  const callCore = async (method, args) => {
    calls.push([method, args]);
    if (over[method]) return over[method](args);
    if (method === 'task.fixFromReview') {
      return args.worker_id
        ? { id: 'F1', seq: 9, state: 'assigned', spec: 'fix it', from_review: args.review_id, assigned: { worker_id: args.worker_id, new_lease: { id: 'L1', holder: args.worker_id } } }
        : { id: 'F1', seq: 9, state: 'open', from_review: args.review_id };
    }
    if (method === 'task.get') return { id: args.task_id, state: 'assigned', acceptance: {}, lease: { id: 'L1', holder: 'w1' } };
    if (method === 'run.get') return { run: {} };
    if (method === 'continuity.resumeLine') return { text: 'resume F1 lease=L1' };
    throw new Error('unexpected ' + method);
  };
  return { C: createCompose({ callCore, manager: () => manager, openManager: async () => manager }), calls };
}

test('without worker_id the tool writes the fix and assigns and sends nothing: the plan does', async () => {
  const { C, calls } = compose();
  const row = await C.fixFromReview({ review_id: 'R' });
  assert.strictEqual(row.id, 'F1');
  assert.deepStrictEqual(calls.map((c) => c[0]), ['task.fixFromReview']);
  assert.deepStrictEqual(calls[0][1], { review_id: 'R' });
});

test('with worker_id the core is asked once (it writes the lease with the fix); no task.assign call is made', async () => {
  const { C, calls } = compose();
  const row = await C.fixFromReview({ review_id: 'R', worker_id: 'rev-2' });
  assert.deepStrictEqual(calls[0], ['task.fixFromReview', { review_id: 'R', worker_id: 'rev-2' }]);
  assert.ok(!calls.some((c) => c[0] === 'task.assign'), 'the lease was written by the same core call');
  assert.strictEqual(row.assigned.worker_id, 'rev-2');
  assert.strictEqual(row.assigned.lease, 'L1');
});

test('the worker is sent its task; a send that fails leaves the lease and says so', async () => {
  const sent = [];
  const base = { _worker: () => ({ substrate: 'claude-code' }), retask() {}, reviewTail: async () => '' };
  const ok = compose({}, { ...base, message: async (m) => { sent.push(m); return { sent: true }; } });
  const a = await ok.C.fixFromReview({ review_id: 'R', worker_id: 'rev-2' });
  assert.strictEqual(sent.length, 1, 'the worker was sent the task');
  assert.strictEqual(sent[0].worker_id, 'rev-2');
  assert.strictEqual(a.assigned.delivered.sent, true);
  const failing = compose({}, { ...base, message: async () => { throw Object.assign(new Error('pipe closed'), { code: 'E_PIPE' }); } });
  const b = await failing.C.fixFromReview({ review_id: 'R', worker_id: 'rev-2' });
  assert.strictEqual(b.assigned.lease, 'L1', 'the lease stands');
  assert.strictEqual(b.assigned.delivered.sent, false);
  assert.match(String(b.assigned.note || ''), /leased to the worker but the task was not sent/);
});

test('a refusal by the core is the tool\'s error as it is: nothing was written, and it names the remedy', async () => {
  const { C } = compose({ 'task.fixFromReview': async () => { throw Object.assign(new Error('no worker row exists for x, so it cannot hold a lease; nothing was written: name a live worker in this run\'s tree, or leave worker_id out and the plan assigns the fix'), { code: 'E_WORKER_NOT_LIVE' }); } });
  await assert.rejects(C.fixFromReview({ review_id: 'R', worker_id: 'x' }), (e) => e.code === 'E_WORKER_NOT_LIVE' && /nothing was written/.test(e.message));
});

test('a follow-up carries no assignment: the answer is the core\'s', async () => {
  const { C, calls } = compose({ 'task.fixFromReview': async () => ({ id: 'FU1', follows_up: { root: 'W' } }) });
  const row = await C.fixFromReview({ review_id: 'R', follow_up: true });
  assert.strictEqual(row.id, 'FU1');
  assert.deepStrictEqual(calls.map((c) => c[0]), ['task.fixFromReview']);
});
