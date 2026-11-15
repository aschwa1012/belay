'use strict';
require('../helpers/tmp.cjs');
// handback-owned-wake.test.cjs — under a plan a hand-back is routine and wakes nobody (release-eval.cjs enrichWakes). A fix the plan made but the
// orchestrator assigned by hand (the step's own assignment was refused) inherits its work's plan, so its hand-back was taken as routine too, and
// nobody told the orchestrator it was done. A hand-back of a task whose current lease the orchestrator took wakes with its evaluation; one a
// plan step assigned is still absorbed. The fact is the lease handed back against the policy step log (handback-owned.cjs), never a worker's word.

const test = require('node:test');
const assert = require('node:assert');
const RE = require('../../src/run/release-eval.cjs');
const { ownedHand } = require('../../src/run/handback-owned.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [{ kind: 'command', argv: ['npm', 'test'], passed: true, exit_code: 0 }] });
const X = () => T('X', { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'b-X', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', passed: false } });
// F: made by a plan step (policy_made), so it takes X's plan; handed back by bx on lease L1 and evaluated done.
const F = (lease = { id: 'L1', holder: 'bx', holder_role: 'worker', granted_at: 120, released_at: 150 }) => T('F', { state: 'done', repairs: 'X', depends_on: ['X'], policy_made: true, handoff: { by: 'bx', at: 150, result: { summary: 'the plan assigned me this' } }, results: rel(160), last_lease: lease });
const stepOf = (over) => ({ seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', outcome: 'done', error: null, row_ref: null, trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 100, finished_at: 125, ...over });
const turnEnd = { event: 'turn_end', worker_id: 'bx', turn: 3, seq: 9 };

async function hand(tasks, steps) {
  const seen = new Map();
  const core = { task: { list: async () => ({ tasks }) }, ...(steps === undefined ? {} : { policy: { list: async (a = {}) => ({ rows: steps.filter((s) => s.seq > (a.since_seq || 0)) }) } }) }; // the step log as policy.list answers it
  const out = await RE.enrichWakes(core, RUN, [{ ...turnEnd }], seen, { forecaster: async () => null });
  return { out, seen };
}

test('6a: a hand-back of a task the orchestrator assigned itself wakes with its evaluation, though it is under a plan', async () => {
  const exception = stepOf({ outcome: 'exception', error: 'E_BUSY: the assignment was refused', row_ref: null }); // the plan's step ended E8; the orchestrator assigned the fix
  const { out, seen } = await hand([X(), F()], [exception]);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(out[0].event, 'turn_end');
  assert.deepStrictEqual(out[0].evaluated.map((e) => e.task_id), ['F'], 'the wake carries the evaluation');
  assert.strictEqual((seen.absorbed || []).length, 0, 'not taken as routine: the stall poll has nothing to settle');
});

test('6b: the same hand-back of a lease a plan step took is still absorbed, by the lease or by the task the step names', async () => {
  for (const step of [stepOf({ row_ref: 'lease:L1' }), stepOf({ row_ref: 'task:F' })]) {
    const { out, seen } = await hand([X(), F()], [step]);
    assert.deepStrictEqual(out, [], step.row_ref);
    assert.deepStrictEqual(seen.absorbed, [{ worker_id: 'bx', task_ids: ['F'] }], step.row_ref);
  }
});

test('6c: a step that ended superseded names the orchestrator\'s lease: owned', async () => {
  const { out } = await hand([X(), F()], [stepOf({ outcome: 'superseded', row_ref: 'lease:L1' })]);
  assert.strictEqual(out.length, 1);
});

test('6d: the plan\'s assignment of the task, then a later one by hand: the later lease is the orchestrator\'s', async () => {
  const later = { id: 'L2', holder: 'bx', holder_role: 'worker', granted_at: 140, released_at: 150 }; // after the step finished at 125
  const { out } = await hand([X(), F(later)], [stepOf({ row_ref: 'task:F' })]);
  assert.strictEqual(out.length, 1, 'a step\'s task row does not claim a lease granted after it finished');
});

test('6e: no lease in the view, or no step log to read: not owned, so the hand-back stays routine as before', async () => {
  const noLease = { ...F(), last_lease: undefined };
  assert.deepStrictEqual((await hand([X(), noLease], [])).out, []);
  assert.deepStrictEqual((await hand([X(), F()], undefined)).out, [], 'no policy.list');
  const broken = { task: { list: async () => ({ tasks: [X(), F()] }) }, policy: { list: async () => { throw new Error('gone'); } } };
  assert.deepStrictEqual(await RE.enrichWakes(broken, RUN, [{ ...turnEnd }], new Map(), { forecaster: async () => null }), [], 'a log that cannot be read');
});

test('6f: a lease held by another worker than the one that handed back is not read as this hand-back\'s', () => {
  assert.strictEqual(ownedHand(F({ id: 'L1', holder: 'other', granted_at: 120 }), []), false);
  assert.strictEqual(ownedHand(F(), []), true);
});

test('6g: a worker\'s own words change nothing: the handed-back result naming the plan does not make it the plan\'s', async () => {
  const claims = { ...F(), handoff: { by: 'bx', at: 150, result: { summary: 'assigned by policy step fix_checks', acted_by: 'policy' } } };
  assert.strictEqual((await hand([X(), claims], [])).out.length, 1);
});

test('6h: only a fix is read so: a root work or a review the orchestrator assigned by hand stays routine under its plan', async () => {
  const root = { ...X(), handoff: { by: 'bx', at: 150 }, results: rel(160), last_lease: { id: 'L5', holder: 'bx', granted_at: 120 } };
  assert.deepStrictEqual((await hand([root], [])).out, []);
});

test('an unplanned task\'s hand-back is as before: it wakes with its evaluation', async () => {
  const plain = T('P', { state: 'done', handoff: { by: 'bx', at: 150 }, results: rel(160), last_lease: { id: 'L9', holder: 'bx', granted_at: 120 } });
  const { out } = await hand([plain], []);
  assert.deepStrictEqual(out[0].evaluated.map((e) => e.task_id), ['P']);
});
