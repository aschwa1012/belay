'use strict';
require('../helpers/tmp.cjs');
// A reviewer's escalation read before its release evaluation lands is filed under the judged work and names the root work's exits,
// and each exit the wake names lifts the halt once the evaluation has landed, whichever verdict the review gave.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const ESC = { kind: 'scope', reason: 'I changed b.txt, outside files_owned' };

async function windowed(e, verdict) {
  const { task } = await M.workDone(e, 'v');
  const review = await e.orch.task.create({ spec: 'review v', depends_on: [task.id], acceptance: { verdict: true } });
  const w = await e.worker('judge-v');
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: 'judge-v' });
  const result = verdict === 'refuted'
    ? { verdict, summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'finding' }], escalate: ESC }
    : { verdict, summary: 's', findings: [], escalate: ESC };
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  return { work: task.id, review: review.id };
}
const live = (e) => e.watcher.active().filter((x) => x.exception === 'escalation' && !x.lifted);
const tick = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };

async function early(label, verdict) {
  const e = await M.env({ label });
  const c = await windowed(e, verdict);
  const sent = (await e.poll()).filter((w) => w.exception === 'escalation');
  return { e, c, sent };
}
async function afterEvaluation(e, c) {
  await M.evaluate(e, c.review);
  await e.poll();
  await tick();
}

for (const verdict of ['refuted', 'holds']) {
  test(`the wake sent before the evaluation is filed under the judged work and names its plan amend (${verdict})`, async () => {
    const { e, c, sent } = await early(`early-${verdict}`, verdict);
    try {
      assert.strictEqual(sent.length, 1, 'one escalation wake before the evaluation');
      assert.strictEqual(sent[0].task_id, c.work, `filed under the review: ${sent[0].text}`);
      assert.match(sent[0].text, /root work's plan|root plan amend/);
      assert.strictEqual(live(e).length, 1);
      assert.strictEqual(live(e)[0].task_id, c.work);
    } finally { await e.close(); }
  });

  test(`an amend of the root work's plan lifts the halt after the evaluation (${verdict})`, async () => {
    const { e, c } = await early(`root-${verdict}`, verdict);
    try {
      await afterEvaluation(e, c);
      assert.strictEqual(live(e).length, 1);
      await e.orch.task.create({ id: c.work, amend: true, policy: M.PLAN });
      await e.poll();
      assert.strictEqual(live(e).length, 0);
    } finally { await e.close(); }
  });
}

// The review stays released after a refuting verdict: the exits the wake names for a handed-back task are accepted and lift.
for (const act of ['reassign', 'cancel']) {
  test(`${act}, named while handed back, is accepted on the refuted review and lifts the halt`, async () => {
    const { e, c } = await early(`act-${act}`, 'refuted');
    try {
      await afterEvaluation(e, c);
      assert.strictEqual((await M.rowOf(e, c.review)).state, 'released');
      if (act === 'reassign') { await e.worker('rx'); await e.orch.task.assign({ task_id: c.review, worker_id: 'rx' }); }
      else await e.orch.task.cancel({ task_id: c.review });
      await e.poll();
      assert.strictEqual(live(e).length, 0);
    } finally { await e.close(); }
  });
}

test('a holds review goes done and the root work plan amend is the exit that works', async () => {
  const { e, c } = await early('holds-done', 'holds');
  try {
    await afterEvaluation(e, c);
    assert.strictEqual((await M.rowOf(e, c.review)).state, 'done');
    await e.orch.task.create({ id: c.work, amend: true, policy: M.PLAN });
    await e.poll();
    assert.strictEqual(live(e).length, 0);
  } finally { await e.close(); }
});
