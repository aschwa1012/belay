'use strict';
require('../helpers/tmp.cjs');
// status-facts-red.test.cjs — a red merged head: the repair of the head is built and merged though the head is red (the executor's `repairsHead`, now in build-gate.cjs),
// an ordinary dependent waits, and the reader says the same as the executor; a step put back for E_NOT_NOW is named; a merging row whose owner is gone holds nothing.

const { test } = require('node:test');
const assert = require('node:assert');

const GF = require('../../src/run/gate-facts.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const RF = require('../../src/run/policy-rounds.cjs');

const RUN = 'run1';
const BRANCH = `belay/integrate/${RUN}`;
const PLAN = { build: { worker: 'b1' }, integrate: 'on_hold', fix: 'builder', review: { worker: 'rv' } };
let n = 0;
const task = (id, o = {}) => ({ id, run_id: RUN, state: 'open', seq: ++n, depends_on: [], lease: null, policy: PLAN, policy_rev: 1, acceptance: null, integration: null, review: null, ...o });
const snapOf = (tasks, o = {}) => ({ runId: RUN, run: { id: RUN, ended_at: null, paused_at: null }, now: 1e12, tasks, integrations: [], steps: [], failures: [], rounds: { caps: RF.capsOf({}) }, maxBuilds: 4, ...o });
const red = { id: 'i1', acted_by: 'policy', run_id: RUN, seq: 9, written_at: 1e12 - 1000, state: 'evaluated', passed: false, into_branch: BRANCH, task_ids: ['w'], merged: [{ task_id: 'w', sha: 'abc' }], checks: [{ argv: ['npm', 'test'], exit_code: 1, passed: false, task_ids: ['w'], detail: { stderr_tail: 'FAIL pins' } }] };
const merged = { state: 'merged', id: 'i1', passed: false, checks_passed: false, checks_failing: ['npm test'] };

test('the repair of a red head is built; an ordinary dependent of the red work waits; the reader says the same as the executor', () => {
  const w = task('w', { state: 'done', integration: merged, handoff: { by: 'b1', at: 1 }, review: { state: 'holds', review_id: 'rw' } });
  const rw = { id: 'rw', run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['w'], results: { trigger: 'release' }, seq: 50 };
  const clean = task('clean', { state: 'done', integration: { state: 'merged', id: 'i0', passed: true, checks_passed: true } });
  const repair = task('repair', { worktree: { base_ref: BRANCH } });
  const waits = task('waits', { depends_on: ['w'], worktree: { base_ref: 'main' } });
  const onRed = task('onRed', { depends_on: ['w'], worktree: { base_ref: BRANCH } });
  const snap = snapOf([w, rw, clean, repair, waits, onRed], { integrations: [red] });
  const builds = due(snap).filter((d) => d.step === 'build').map((d) => d.task_id);
  const why = GF.blockedBy(snap);
  assert.ok(!builds.includes('waits'), 'a dependent of the red work whose tree is not cut from the integration branch waits for a green head');
  for (const id of ['repair', 'onRed']) { assert.ok(builds.includes(id), `${id}: a repair of the head is built`); assert.strictEqual(why.get(id).code, 'ready', `${id}: the reader agrees`); }
  assert.strictEqual(why.get('waits').code, 'dep_checks_failed');
  assert.match(why.get('waits').text, /merged but its checks failed on the merged head/);
});

test('a dependent of merged work whose checks were cut, not failed, is told that they did not finish', () => {
  const w = task('w', { state: 'done', integration: { state: 'merged', id: 'i1', passed: null, checks_unfinished: ['npm test'] } });
  const b = GF.blockedBy(snapOf([w, task('waits', { depends_on: ['w'], worktree: { base_ref: 'main' } })])).get('waits');
  assert.strictEqual(b.code, 'dep_checks_unfinished');
  assert.match(b.text, /did not finish on the merged head \(npm test\)/);
});

test('a merge waits for the red head\'s repair, and a repair of the head does not', () => {
  const other = task('other', { state: 'done', review: { state: 'holds', review_id: 'ro' }, worktree: { base_ref: 'main' } });
  const ro = { id: 'ro', run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['other'], results: { trigger: 'release' }, seq: 60 };
  const w = task('w', { state: 'done', integration: merged, handoff: { by: 'b1', at: 1 }, review: { state: 'holds', review_id: 'rw' } });
  const rw = { id: 'rw', run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['w'], results: { trigger: 'release' }, seq: 50 };
  const snap = snapOf([w, rw, other, ro], { integrations: [red] });
  assert.ok(!due(snap).some((d) => d.step === 'integrate' && d.task_id === 'other'));
  assert.strictEqual(GF.blockedBy(snap).get('other').code, 'branch_red');
});

test('a step the plan put back for E_NOT_NOW is named with its cause, and a merging row whose owner is gone holds no merge', () => {
  const t = task('t');
  const snap = snapOf([t]);
  const cand = due(snap).find((d) => d.step === 'build');
  const row = { seq: 5, run_id: RUN, step: 'build', trigger_table: cand.trigger.table, trigger_id: cand.trigger.id, trigger_seq: cand.trigger.seq, task_id: 't', outcome: 'skipped', error: 'E_NOT_NOW: waiting for reviewer rv-1, busy with task T (since 40000 ms)', at: 1e12 - 5000 };
  const why = GF.blockedBy({ ...snap, steps: [row] }).get('t');
  assert.strictEqual(why.code, 'waiting_now');
  assert.match(why.text, /the plan tried build 5s ago and put it back: E_NOT_NOW: waiting for reviewer rv-1, busy with task T/);
  const held = task('h', { state: 'done', review: { state: 'holds', review_id: 'r1' } });
  const r1 = { id: 'r1', run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['h'], results: { trigger: 'release' }, seq: 99 };
  const ghost = { id: 'iM', run_id: RUN, state: 'merging', task_ids: ['x'], stale: true };
  assert.strictEqual(GF.blockedBy(snapOf([held, r1], { integrations: [ghost] })).get('h').code, 'ready');
  assert.deepStrictEqual(due(snapOf([held, r1], { integrations: [ghost] })).map((d) => d.step), ['integrate']);
  assert.strictEqual(GF.blockedBy(snapOf([held, r1], { integrations: [{ ...ghost, stale: false }] })).get('h').code, 'merge_busy');
});

test('a step waiting for a busy named worker reads as the reason of the task, with the wait in minutes', () => {
  const t = task('t');
  const snap = snapOf([t]);
  const cand = due(snap).find((d) => d.step === 'build');
  const since = snap.now - 12 * 60000;
  const row = { seq: 6, run_id: RUN, step: 'build', trigger_table: cand.trigger.table, trigger_id: cand.trigger.id, trigger_seq: cand.trigger.seq, task_id: 't', outcome: 'skipped', error: 'E_NOT_NOW: waiting for reviewer rv-x, busy with task T2, waiting since ' + since + '; the claim is reopened and the step retaken once it is free', at: since };
  const why = GF.blockedBy({ ...snap, steps: [row] }).get('t');
  assert.strictEqual(why.code, 'waiting_now');
  assert.match(why.text, /^waiting for reviewer rv-x, busy with task T2, 12 min: the claim is reopened/);
});

test('a work evaluated outside the plan says so instead of ready; one evaluated after its hand-back is the plan own', () => {
  const outside = task('out', { state: 'done', results: { evaluated_at: 100, trigger: null } });
  const own = task('own', { state: 'done', handoff: { at: 50, by: 'b1' }, results: { evaluated_at: 100, trigger: null } });
  const why = GF.blockedBy(snapOf([outside, own]));
  assert.strictEqual(why.get('out').code, 'outside_plan');
  assert.match(why.get('out').text, /evaluated outside the plan.*review and merge it yourself/);
  assert.strictEqual(why.get('own').code, 'awaiting_review', 'evaluated at or after the latest hand-back: the plan own');
});

test('on a fresh pass the fifth ready task says four tasks ahead of it take the four slots, not that no build is in flight', () => {
  const rows = Array.from({ length: 6 }, (_, i) => task('t' + i));
  const why = GF.blockedBy(snapOf(rows));
  assert.strictEqual(why.get('t0').code, 'ready');
  assert.strictEqual(why.get('t4').code, 'no_slot');
  assert.match(why.get('t4').text, /^0 builds in flight and 4 tasks ahead of it take the run's 4 build slots this pass/);
});

test('the snapshot names ten build slots when the run declares none, and no_slot says the number', async () => {
  const unset = await GF.extend({ runId: RUN, run: { id: RUN }, tasks: [] }, async () => ({ revisions: [] }));
  assert.strictEqual(unset.maxBuilds, 10);
  assert.strictEqual((await GF.extend({ runId: RUN, run: { id: RUN, max_parallel_builds: 4 }, tasks: [] }, async () => ({ revisions: [] }))).maxBuilds, 4, 'a declared value wins');
  const rows = Array.from({ length: 12 }, (_, i) => task('t' + i));
  const why = GF.blockedBy(snapOf(rows, { maxBuilds: unset.maxBuilds }));
  assert.strictEqual(why.get('t9').code, 'ready');
  assert.strictEqual(why.get('t10').code, 'no_slot');
  assert.match(why.get('t10').text, /^0 builds in flight and 10 tasks ahead of it take the run's 10 build slots this pass/);
});

test('a task whose step waits behind a worker with other steps queued says how many wait behind it, counting only steps still due', () => {
  const t = task('t'), u = task('u');
  const snap = snapOf([t, u]);
  const cands = due(snap).filter((d) => d.step === 'build');
  const since = snap.now - 12 * 60000;
  const rowOf = (seq, cand, id, ago) => ({ seq, run_id: RUN, step: 'build', trigger_table: cand.trigger.table, trigger_id: cand.trigger.id, trigger_seq: cand.trigger.seq, task_id: id, outcome: 'skipped', error: 'E_NOT_NOW: waiting for reviewer rv-x, busy with task T2, waiting since ' + (since + ago) + '; the claim', at: since });
  const row = rowOf(6, cands.find((d) => d.task_id === 't'), 't', 0);
  const other = rowOf(7, cands.find((d) => d.task_id === 'u'), 'u', 1000);
  assert.match(GF.blockedBy({ ...snap, steps: [row] }).get('t').text, /^waiting for reviewer rv-x, busy with task T2, 12 min: the claim/, 'alone: no count');
  assert.match(GF.blockedBy({ ...snap, steps: [row, other] }).get('t').text, /12 min, 2 steps wait behind it: the claim/);
  const gone = GF.blockedBy({ ...snap, tasks: [t, { ...u, state: 'cancelled' }], steps: [row, other] }).get('t').text;
  assert.ok(!/steps wait behind it/.test(gone), 'the other step\'s task was cancelled: its wait row no longer counts');
});
