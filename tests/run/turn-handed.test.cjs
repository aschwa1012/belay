'use strict';
require('../helpers/tmp.cjs');
// turn-handed.test.cjs: under a plan only the end of a turn that handed a task back itself is routine. A turn that ends without a hand-back (a question, say)
// wakes, also while an older hand-back is being checked or when its check has just come in. A fixed order of events over plain rows.

const test = require('node:test');
const assert = require('node:assert');
const RE = require('../../src/run/release-eval.cjs');

const handed = (at, over = {}) => ({ id: 't1', run_id: 'r', state: 'released', policy: { build: {} }, handoff: { by: 'w1', at }, results: null, ...over });
const checked = (at) => ({ trigger: 'release', evaluated_at: at, passed: false, executable: true, checks: [] });
function harness() {
  const s = { tasks: [], broken: false, failures: [] }, seen = new Map();
  const core = { task: { list: async () => { if (s.broken) throw new Error('busy'); return { tasks: s.tasks }; } }, memory: { events: async ({ kinds }) => ({ events: s.failures.filter((e) => kinds.includes(e.kind)) }) } };
  const poll = async (events) => (await RE.enrichWakes(core, 'r', events, seen, { forecaster: async () => null })).map((e) => [e.event, e.turn]);
  return { s, seen, poll, end: (turn, over = {}) => poll([{ worker_id: 'w1', event: 'turn_end', turn, seq: turn, ...over }]) };
}

test('each hand-back is routine once, at the end of its own turn; every other turn end wakes once', async () => {
  const { s, poll, end } = harness();
  s.tasks = [handed(10)];
  assert.deepStrictEqual(await end(1), [], 'the hand-back, its check still running');
  assert.deepStrictEqual(await end(2), [['turn_end', 2]], 'a question while the check runs');
  s.tasks = [handed(10, { results: checked(20) })];
  assert.deepStrictEqual(await poll([]), [], 'the check comes in: routine');
  s.tasks = [handed(10, { state: 'assigned', results: checked(30) })];
  assert.deepStrictEqual(await end(3), [['turn_end', 3]], 'a question as the check, run again, comes in');
  s.tasks = [handed(40)];
  assert.deepStrictEqual(await end(4), [], 'handed back again');
  s.tasks = [handed(40, { state: 'done', results: checked(50) })];
  assert.deepStrictEqual(await poll([]), []);
  s.tasks = [handed(60, { results: checked(70) })];
  assert.deepStrictEqual(await end(5), [], 'a hand-back whose check is in before its turn ends');
  assert.deepStrictEqual(await poll([]), []);
});

test('a turn end that starts a cancelled check again wakes, and still arms the stall wake that follows the check', async () => {
  const { s, seen, poll, end } = harness();
  s.tasks = [handed(10)];
  assert.deepStrictEqual(await end(1), []);
  s.failures = [{ id: 'f1', kind: 'release_failed', code: 'E_CANCELLED', task_id: 't1', worker_id: 'w1', written_at: 15, message: JSON.stringify({ turn: 1, by: 'pause' }) }];
  assert.deepStrictEqual(await poll([]), []);
  assert.strictEqual(seen.pending.size, 0, 'a pause cancelled the check: nothing is watched');
  seen.absorbed = []; // the stall watcher has read it
  assert.deepStrictEqual(await end(2), [['turn_end', 2]]);
  assert.deepStrictEqual(seen.absorbed, [{ worker_id: 'w1', task_ids: ['t1'] }]);
});

test('a turn end that stands for two turns wakes, and so does the one after a failed read of the tasks', async () => {
  const two = harness();
  two.s.tasks = [handed(10)];
  assert.deepStrictEqual(await two.end(2, { turns_skipped: 1 }), [['turn_end', 2]]);
  const failed = harness();
  failed.s.broken = true;
  assert.deepStrictEqual(await failed.end(1), [['turn_end', 1]]);
  Object.assign(failed.s, { broken: false, tasks: [handed(10)] });
  assert.deepStrictEqual(await failed.end(2), [['turn_end', 2]], 'which of the two turns handed it back is not known');
  failed.s.tasks = [handed(20)];
  assert.deepStrictEqual(await failed.end(3), []);
});
