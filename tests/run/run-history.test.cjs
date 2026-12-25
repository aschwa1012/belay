'use strict';
require('../helpers/tmp.cjs');
// run-history.test.cjs: after `belay run --continue` the wakes begin from what the earlier life of the run left: its turns, its checks and the deaths that
// left no task behind are not announced again, and what the present life brings is. Rows and events only; no process is started.

const test = require('node:test');
const assert = require('node:assert');
const RH = require('../../src/run/run-history.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');

const RUN = 'r';
const row = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 4, seq: 1, pid: 100, pid_alive: false, mid_turn: 0, ...over });
const dead = (id, over = {}) => row(id, { state: 'dead', exited_at: 9000, ...over });
const coreOf = (s) => ({ worker: { list: async () => ({ workers: s.workers }) }, task: { list: async () => ({ tasks: s.tasks || [] }) } });
const told = (events) => events.map((e) => [e.worker_id, e.event, e.turn, e.turns_skipped || 0]);

test('old turns are not announced, a death only when it left a task; a worker that is started again is news', async () => {
  const s = { workers: [row('free'), row('held'), row('died', { state: 'dead' }), row('ended', { state: 'stopped' })] };
  let { baseline } = await RH.read(coreOf(s), RUN);
  const look = (...rows) => { const r = diffWorkers({ prev: baseline, rows, runId: RUN, nowMs: 0, graceMs: 100, sinceAt: 5000 }); baseline = r.next; return told(r.events); };
  assert.deepStrictEqual(look(...s.workers), [], 'the interactive window looks before the attach has settled the rows');
  assert.deepStrictEqual(look(dead('free'), dead('held', { leases_released: [{ lease_id: 'l', task_id: 't' }] })), [['held', 'death', 4, 0]]);
  const again = { pid: 200, turns: 5 };
  assert.deepStrictEqual(look(dead('held', again), dead('died', again), row('ended', { ...again, pid_alive: true })),
    [['held', 'turn_end', 5, 0], ['held', 'death', 5, 0], ['died', 'turn_end', 5, 0], ['died', 'death', 5, 0], ['ended', 'turn_end', 5, 0]]);
});

test('a failed turn wakes though the plan made up the check of an older hand-back that the crash had cut off, and that task is with the worker again', async () => {
  const task = { id: 't1', run_id: RUN, state: 'released', policy: { build: {} }, handoff: { by: 'w1', at: 10 }, results: null };
  const s = { workers: [row('w1')], tasks: [task] };
  const { evalSeen } = await RH.read(coreOf(s), RUN);
  s.tasks = [{ ...task, state: 'assigned', results: { trigger: 'release', evaluated_at: 20, passed: false, executable: true, checks: [] } }];
  const end = (turn, over) => RE.enrichWakes(coreOf(s), RUN, [{ worker_id: 'w1', event: 'turn_end', turn, seq: turn, ...over }], evalSeen, { workers: s.workers });
  assert.deepStrictEqual(told(await end(5, { turn_error: { turn: 5, subtype: null, cause: 'usage_limit' } })), [['w1', 'turn_end', 5, 0]]);
  assert.deepStrictEqual(evalSeen.absorbed, [{ worker_id: 'w1', task_ids: ['t1'] }], 'the stall wake still follows the hand-back');
  s.tasks = [{ ...s.tasks[0], results: { ...s.tasks[0].results, evaluated_at: 30 } }];
  assert.deepStrictEqual(told(await end(6)), [['w1', 'turn_end', 6, 0]], 'nor is a clean turn taken for that hand-back');
});

test('an escalation without a plan that nobody answered is told, and a failed read of the tasks leaves everything to be told', async () => {
  const esc = { id: 't1', run_id: RUN, state: 'released', policy: null, handoff: { by: 'w1', at: 10, result: { escalate: { kind: 'question', reason: 'which port?' } } }, results: null };
  const s = { workers: [row('w1'), row('w2')], tasks: [esc] };
  const h = await RH.read(coreOf(s), RUN);
  const { events } = diffWorkers({ prev: h.baseline, rows: s.workers, runId: RUN, nowMs: 0, graceMs: 100 });
  assert.deepStrictEqual(events.map((e) => e.worker_id), ['w1']);
  assert.ok((await RE.enrichWakes(coreOf(s), RUN, events, h.evalSeen, { workers: s.workers })).some((e) => /which port/.test(e.text || '')));
  const broken = { ...coreOf(s), task: { list: async () => { throw new Error('busy'); } } };
  assert.deepStrictEqual((await RH.read(broken, RUN)).baseline, {});
});

test('a failed turn wakes though an older task of the worker was checked in the earlier life; a check of the present life is news', async () => {
  const task = { id: 't1', run_id: RUN, state: 'done', policy: { build: {} }, handoff: { by: 'w1', at: 10 }, results: { trigger: 'release', evaluated_at: 20, passed: true, executable: true, checks: [] } };
  const s = { workers: [row('w1')], tasks: [task] };
  const { evalSeen } = await RH.read(coreOf(s), RUN);
  assert.strictEqual(evalSeen.policyArmed, true, 'the plan is known without an old turn to show it');
  const failed = { worker_id: 'w1', event: 'turn_end', turn: 5, seq: 2, turn_error: { turn: 5, subtype: null, cause: 'usage_limit' } };
  assert.deepStrictEqual(told(await RE.enrichWakes(coreOf(s), RUN, [failed], evalSeen, { workers: s.workers })), [['w1', 'turn_end', 5, 0]]);
  s.tasks = [{ ...task, policy: null, results: { ...task.results, evaluated_at: 30 } }];
  assert.deepStrictEqual((await RE.enrichWakes(coreOf(s), RUN, [{ ...failed, turn_error: undefined }], evalSeen, { workers: s.workers }))[0].evaluated.map((e) => e.task_id), ['t1']);
});
