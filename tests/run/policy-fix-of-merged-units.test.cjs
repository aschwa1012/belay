'use strict';
require('../helpers/tmp.cjs');
// The conditions of "a held fix of merged work is merged by the plan", one by one, on rows (the flows are in policy-fix-of-merged.test.cjs):
// the gate, the list of fixes that did not land in the done summary (and what "merged via a fix" may say), and the closing report's line for such a work.

const { test } = require('node:test');
const assert = require('node:assert');
const BG = require('../../src/run/build-gate.cjs');
const DS = require('../../src/run/done-summary.cjs');
const DR = require('../../src/run/done-report.cjs');

const RUN = 'r';
const PLAN = JSON.stringify({ review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' });
const X = { id: 'X', run_id: RUN, state: 'done', policy: PLAN, integration: { state: 'merged' }, review: { state: 'holds', review_id: 'R' }, seq: 1 };
const R = { id: 'R', run_id: RUN, state: 'done', depends_on: ['F'], acceptance: { verdict: true }, seq: 3, handoff: { by: 'rv' }, results: { executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
const F = (extra = {}) => ({ id: 'F', repairs: 'X', state: 'done', run_id: RUN, depends_on: ['X'], integration: { state: 'not_merged' }, seq: 2, ...extra });
const gate = (fix, more = [], x = X, rev = R) => BG.unmergedFixOf(x, { runId: RUN, byId: new Map([x, rev, fix, ...more].filter(Boolean).map((t) => [t.id, t])) }, null);
const sum = (fix, rows = []) => { const all = [X, R, fix, ...rows]; return DS.summaryOf({ runId: RUN, all, byId: new Map(all.map((t) => [t.id, t])), tasks: all, integrates: true }); };

test('the gate: a fix of another run, and a deciding review with no row, are not a fix to merge (and nothing throws)', () => {
  assert.strictEqual(gate(F()).id, 'F');
  assert.strictEqual(gate(F({ run_id: 'other' })), null, 'another run\'s fix is not this run\'s to merge');
  assert.strictEqual(gate(F(), [], X, null), null, 'the deciding review has no row: nothing to judge by');
});

test('the gate: a later held review of the work alone, which does not list the fix, still lets the fix merge when another review holds the fix', () => {
  const R5 = { id: 'R5', run_id: RUN, state: 'done', depends_on: ['X'], acceptance: { verdict: true }, seq: 9, results: { executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  const x5 = { ...X, review: { state: 'holds', review_id: 'R5' } };
  assert.strictEqual(gate(F(), [R], x5, R5).id, 'F', 'R holds F; R5 decides the work');
  assert.strictEqual(gate(F(), [{ ...R, state: 'released', results: { executable: true, passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] } }], x5, R5), null, 'a review that refutes the fix holds nothing');
  assert.strictEqual(gate(F(), [{ ...R, state: 'cancelled' }], x5, R5), null, 'a cancelled review holds nothing');
  assert.strictEqual(gate(F(), [{ ...R, state: 'released', results: { executable: false, passed: false, checks: [{ kind: 'verdict', executable: false, passed: false }] } }], x5, R5), null, 'a review that has not answered holds nothing');
  assert.deepStrictEqual(BG.unmergedFixesOf(x5, { runId: RUN, byId: new Map([x5, R5, R, F(), F({ id: 'G', seq: 4 })].map((t) => [t.id, t])) }, null).map((t) => t.id), ['F'], 'every fix a review holds, and only those: G has no review');
  assert.strictEqual(gate(F(), [], x5, R5), null, 'no review of the fix at all');
});

test('the done summary lists a done fix of merged work that did not land, and only that', () => {
  const left = (fix, rows) => sum(fix, rows).not_merged.map((n) => n.id);
  assert.deepStrictEqual(left(F()), ['F']);
  assert.deepStrictEqual(left(F({ state: 'open' })), [], 'a fix still being worked is not a done fix');
  assert.deepStrictEqual(left(F({ follows_up: { root: 'X' } })), [], 'a follow-up is counted by its own record');
  assert.deepStrictEqual(left(F({ integration: null })), [], 'a fix with no tree has nothing to merge');
  assert.deepStrictEqual(left(F({ integration: { state: 'merged' } })), [], 'on the branch');
  assert.deepStrictEqual(left(F({ repairs: 'Y' }), [{ id: 'Y', run_id: RUN, state: 'done', policy: PLAN, integration: { state: 'not_merged' }, seq: 7 }]).includes('F'), false, 'a fix of work that is itself not merged is that work\'s story');
  assert.deepStrictEqual(sum(F({ integration: { state: 'conflict' } })).not_merged, [{ id: 'F', why: 'conflict' }], 'the integration\'s own state names why');
});

test('"merged via a fix" is said only when a fix of the work landed', () => {
  assert.strictEqual(sum(F()).merged.via_fix, 0, 'the fix is not on the branch');
  assert.strictEqual(sum(F({ integration: { state: 'merged' } })).merged.via_fix, 1);
  assert.strictEqual(sum(F({ integration: null })).merged.via_fix, 1, 'a fix with no tree is judged by nothing, as before');
  const c = sum(F({ conflict_fix: true }));
  assert.strictEqual(c.merged.via_conflict_fix, 0);
});

test('the closing report says on the work\'s line that its fix is not merged', () => {
  const all = [X, R, F()];
  const report = DR.reportOf({ summary: sum(F()), runId: RUN, all, byId: new Map(all.map((t) => [t.id, t])), tasks: all, shouldFix: [], newest: null, own: 'belay/integrate/r', steps: [] });
  const line = report.works.find((w) => w.id === 'X');
  assert.match(line.ended, /^merged.*, but fix F is not merged/, JSON.stringify(line));
  assert.deepStrictEqual(report.not_merged.map((n) => n.id), ['F']);
});
