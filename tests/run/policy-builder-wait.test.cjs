'use strict';
require('../helpers/tmp.cjs');
// policy-builder-wait.test.cjs — a task queued behind a builder that already holds another task (a build `share` label's builder, or `build: { worker }` naming a busy
// worker) is a wait on that builder: due() lists it with `waits`, it is never `capped` and spends no build slot, so with max_parallel_builds 2 one shared builder with
// N queued tasks uses one slot and another lane starts. Pure rows: due, buildsInFlight, blockedBy and the hand-back wake's carried reading.

const test = require('node:test');
const assert = require('node:assert');
const { due, buildsInFlight } = require('../../src/run/policy-exec.cjs');
const GF = require('../../src/run/gate-facts.cjs');
const { untaken } = require('../../src/run/policy-carried.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
let seq = 10;
const task = (id, over = {}) => ({ id, seq: seq++, run_id: RUN, state: 'open', policy: null, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acceptance: {}, written_at: 50, ...over });
const held = (id, worker, plan) => task(id, { state: 'assigned', policy: plan, lease: { id: `L-${id}`, holder: worker, expired: false } });
const named = (w) => ({ build: { worker: w } });
const own = { build: { spawn: { agent_type: 'coder' } } };
const shared = (label) => ({ build: { share: label, spawn: { agent_type: 'coder' } } });
const claim = (over) => ({ seq: seq++, run_id: RUN, step: 'build', outcome: 'done', trigger_table: 'task', trigger_id: over.task_id, trigger_seq: 1, ...over });
const snapOf = (tasks, steps = [], maxBuilds = 2) => ({ runId: RUN, run: { id: RUN }, tasks, integrations: [], steps, failures: [], now: 5000, rounds: { caps: {} }, maxBuilds });
const builds = (snap) => due(snap).filter((c) => c.step === 'build');
const shape = (out) => out.map((c) => [c.task_id, !!c.capped, c.waits ? c.waits.task : null]);

test('a task named for a busy worker waits on it: listed, not capped, no slot spent, so another lane starts', () => {
  const tasks = [held('A', 'b1', named('b1')), task('B', { policy: named('b1') }), task('C', { policy: named('b1') }), task('D', { policy: own })];
  assert.strictEqual(buildsInFlight({ runId: RUN, tasks, steps: [] }).size, 1);
  const out = builds(snapOf(tasks));
  assert.deepStrictEqual(shape(out), [['B', false, 'A'], ['C', false, 'A'], ['D', false, null]]);
  assert.strictEqual(out[0].waits.worker, 'b1');
});

test('a started build claim for a task handed to a busy builder is not counted as a build in flight', () => {
  const tasks = [held('A', 'b1', named('b1')), task('B', { policy: named('b1') })];
  const steps = [claim({ task_id: 'B', outcome: 'started', worker_id: 'b1' })];
  assert.deepStrictEqual([...buildsInFlight({ runId: RUN, tasks, steps })], ['A']);
});

test('a share label with a live busy builder: N queued tasks use one slot and another lane starts (cap 2)', () => {
  const tasks = [held('A', 'bld-1', shared('lane')), task('B', { policy: shared('lane') }), task('C', { policy: shared('lane') }), task('D', { policy: shared('lane') }), task('E', { policy: own })];
  const steps = [claim({ task_id: 'A', share: 'lane', worker_id: 'bld-1' })];
  const out = builds(snapOf(tasks, steps));
  assert.deepStrictEqual(out.map((c) => [c.task_id, !!c.capped, c.waits ? c.waits.worker : null]), [['B', false, 'bld-1'], ['C', false, 'bld-1'], ['D', false, 'bld-1'], ['E', false, null]]);
});

test('a share label whose builder is not spawned yet: the first task spawns it, the others wait on that task and spend no slot', () => {
  const tasks = [task('A', { policy: shared('lane') }), task('B', { policy: shared('lane') }), task('C', { policy: shared('lane') }), task('E', { policy: own })];
  const out = builds(snapOf(tasks));
  assert.deepStrictEqual(shape(out).sort(), [['A', false, null], ['B', false, 'A'], ['C', false, 'A'], ['E', false, null]]);
  assert.ok(out.find((c) => c.task_id === 'B').waits.spawn);
  const started = [claim({ task_id: 'A', share: 'lane', worker_id: 'bld-1', outcome: 'started' })];
  const again = builds(snapOf(tasks, started));
  assert.deepStrictEqual(again.filter((c) => c.waits).map((c) => [c.task_id, c.waits.task]).sort(), [['B', 'A'], ['C', 'A']]);
});

test('task_list wording: a waiting task names its builder, or the task that spawns it; never not_due, no_slot or nobody assigned', () => {
  const tasks = [held('A', 'bld-1', shared('lane')), task('B', { policy: shared('lane') }), task('N', { policy: named('b1') }), held('M', 'b1', named('b1')),
    task('S1', { policy: shared('late') }), task('S2', { policy: shared('late') })];
  const steps = [claim({ task_id: 'A', share: 'lane', worker_id: 'bld-1' })];
  const got = GF.blockedBy(snapOf(tasks, steps, 2));
  assert.deepStrictEqual([got.get('B').code, got.get('B').worker, got.get('B').task], ['waiting_builder', 'bld-1', 'A']);
  assert.match(got.get('B').text, /waiting for builder bld-1, busy with task A/);
  assert.match(got.get('N').text, /waiting for builder b1, busy with task M/);
  assert.strictEqual(got.get('S2').code, 'waiting_builder');
  assert.match(got.get('S2').text, /builder of share late, which task S1 spawns and is not up yet/);
  for (const id of ['B', 'N', 'S2']) assert.ok(!/not_due|no_slot|nobody is assigned/.test(got.get(id).code + got.get(id).text), id);
});

test('the hand-back wake does not name a task that only waits for a live busy builder', () => {
  const tasks = [held('A', 'b1', named('b1')), task('B', { policy: named('b1') })];
  assert.deepStrictEqual(untaken(snapOf(tasks)), [], 'B is carried by the plan: listed by due(), waiting for b1');
  const w = createStallWatcher({ core: {}, runId: RUN, planned: () => true, now: () => 0 });
  const seen = { absorbed: [{ worker_id: 'b9', task_ids: ['Z'] }], pending: new Map() };
  assert.deepStrictEqual(w.poll(seen, snapOf(tasks), []), [], 'no stall wake for a wait on a live builder');
});

test('the hand-back wake does not name a label task behind a builder still being spawned (it was untaken before the wait was listed)', () => {
  const tasks = [task('A', { policy: shared('lane') }), task('B', { policy: shared('lane') })];
  assert.deepStrictEqual(untaken(snapOf(tasks)), [], 'A spawns the builder, B waits on A: both are carried');
  const started = [claim({ task_id: 'A', share: 'lane', worker_id: 'bld-1', outcome: 'started' })];
  assert.deepStrictEqual(untaken(snapOf(tasks, started)), [], 'B waits on the spawning claim of A');
});
