'use strict';
require('../helpers/tmp.cjs');
// queue-notice.test.cjs — a long queue behind one worker is a derived, non-halting notice (ADR 0074 amendment 21): named once the oldest wait passes 30 minutes,
// with the worker, what it is busy with and how many steps wait, gone when the steps are taken; shown by `belay notices` (queueEvents) and the task's blocked line.

const test = require('node:test');
const assert = require('node:assert');
const QN = require('../../src/run/queue-notice.cjs');
const { queueEvents } = require('../../src/cli/cmd-notices.cjs');

const MIN = 60000;
const NOW = 1e12;
const wait = (seq, worker, busy, agoMin, over = {}) => ({ seq, run_id: 'r', step: 're_review', task_id: `T${seq}`, outcome: 'skipped', error: `E_NOT_NOW: waiting for refuter ${worker}, busy with task ${busy}, waiting since ${NOW - agoMin * MIN}; the claim is reopened and the step retaken once it is free`, ...over });

test('under the threshold there is no notice; past it there is one per worker, with the count and the task it is busy with now', () => {
  assert.deepStrictEqual(QN.queued([wait(1, 'rv', 'X', 29)], NOW), []);
  const q = QN.queued([wait(1, 'rv', 'X', 45), wait(2, 'rv', 'Y', 10), wait(3, 'rv2', 'Z', 5)], NOW);
  assert.strictEqual(q.length, 1, 'rv2 has waited only 5 minutes');
  assert.deepStrictEqual([q[0].worker, q[0].steps, q[0].busy, q[0].step_seqs, Math.round(q[0].waiting_ms / MIN)], ['rv', 2, 'Y', [1, 2], 45], 'the newest row says what it is busy with');
  assert.match(QN.text(q[0]), /^refuter rv is busy with task Y; 2 steps wait behind it, the longest 45 min\./);
});

test('a step that was taken (its row is done) or a worker that was paused is read from the rows as they stand', () => {
  assert.deepStrictEqual(QN.queued([wait(1, 'rv', 'X', 90, { outcome: 'done', error: null })], NOW), [], 'taken: the notice is gone');
  const paused = { ...wait(1, 'rv', 'X', 90), error: `E_NOT_NOW: waiting for refuter rv, busy with task X (paused by operator), waiting since ${NOW - 90 * MIN}; the claim` };
  const [q] = QN.queued([paused], NOW);
  assert.strictEqual(q.paused_by, 'operator');
  assert.match(QN.text(q), /^refuter rv is paused by operator, holding task X; 1 step waits behind it, the longest 90 min\. Nothing is wrong: they run when it is resumed$/, 'a paused worker is not advised to be stopped or reassigned');
  assert.ok(!/stop it|give the work/.test(QN.text(q)));
});

test('belay notices: a step_queued event per queue, citing the step rows, with no wake and nothing else changed', () => {
  const ev = queueEvents([wait(4, 'rv', 'X', 50), wait(5, 'rv', 'X', 40)], 'run-1', NOW);
  assert.deepStrictEqual(ev.map((e) => [e.kind, e.worker_id, e.busy_task, e.steps, e.run_id]), [['step_queued', 'rv', 'X', 2, 'run-1']]);
  assert.strictEqual(ev[0].ts, NOW - 50 * MIN);
  assert.match(ev[0].source, /policy steps 4, 5/);
  assert.deepStrictEqual(queueEvents([], 'run-1', NOW), []);
});

test('steps behind one worker are counted from the rows', () => {
  const steps = [wait(1, 'b1', 'X', 50), wait(2, 'b1', 'X', 40)];
  assert.strictEqual(QN.behind(steps, 'b1'), 2);
  assert.strictEqual(QN.behind(steps, 'other'), 0);
});
