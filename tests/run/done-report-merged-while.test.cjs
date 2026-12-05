'use strict';
require('../helpers/tmp.cjs');
// done-report-merged-while.test.cjs: the closing report's line for a work says what the review state was WHEN it merged, from the state the merge
// recorded on its merged[] entry, where that differs from the reviews as they stand now; a work merged while its review did not hold is not
// filed as clean. A row without the record reads exactly as before.

const { test } = require('node:test');
const assert = require('node:assert');
const DRD = require('../../src/run/done-read.cjs');

const RUN = 'run-00000000-0000-4000-8000-000000000001';
const OWN = `belay/integrate/${RUN}`;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const verdict = (v) => ({ trigger: 'release', executable: true, evaluated_at: 1, passed: v === 'holds', checks: [{ kind: 'verdict', executable: true, passed: v === 'holds', detail: { verdict: v, summary: 's', findings: [] } }] });
const review = (id, of, over = {}) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: verdict('holds'), handoff: { by: 'rv' }, ...over });
const rowWith = (merged) => ({ id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: OWN, head_sha: '0123456789abcdef0123', merged });
const reportOf = (tasks, merged) => DRD.derive({ all: tasks, integrations: [rowWith(merged)], steps: [] }, { run: { id: RUN }, workers: [{ run_id: RUN, cost_usd: 0 }], last_done: {} });
const entry = (task_id, review_at_merge) => ({ task_id, sha: 'abc', by_this_call: true, ...(review_at_merge ? { review_at_merge } : {}) });
const lineOf = (r, id) => r.works.find((w) => w.id === id);

test('a work whose review holds now but was not there at the merge says it merged while it had none, and is not filed as clean', () => {
  const tasks = [work('A'), review('R-A', 'A')];
  const before = reportOf(tasks, [entry('A')]); // a row without the field
  assert.deepStrictEqual(lineOf(before, 'A'), { id: 'A', ended: 'merged', reviews: 'held by rv' });
  const both = [work('C'), review('R-C', 'C'), ...tasks];
  const r = reportOf(both, [entry('A', { state: null, review_id: null }), entry('C', { state: 'holds', review_id: 'R-C' })]);
  assert.deepStrictEqual(lineOf(r, 'A'), { id: 'A', ended: 'merged', reviews: 'held by rv; merged while no review' });
  assert.deepStrictEqual(r.works.map((w) => w.id), ['A', 'C'], 'the one merged without a hold is listed with those that need attention, before the clean one');
  assert.deepStrictEqual(reportOf(both, [entry('A'), entry('C')]).works.map((w) => w.id), ['C', 'A'], 'without the record both are clean, in the order given');
});

test('merged while a review was pending, and merged while refuted by a review since answered, are said with the review', () => {
  const r = reportOf([work('A'), review('R-A', 'A'), work('B'), review('R-B', 'B')], [entry('A', { state: 'pending', review_id: 'R-A' }), entry('B', { state: 'refuted', review_id: 'R-B' })]);
  assert.strictEqual(lineOf(r, 'A').reviews, 'held by rv; merged while a review pending');
  assert.strictEqual(lineOf(r, 'B').reviews, 'held by rv; merged while refuted by R-B');
});

test('merged while refuted, then fixed and re-reviewed to hold: the reviews list still holds the refutation, but the work holds now, and the line says it merged while refuted', () => {
  const tasks = [work('A', { review: { review_id: 'R-A2', state: 'holds' } }), review('R-A', 'A', { results: verdict('refuted'), handoff: { by: 'rvP' } }), review('R-A2', 'A', { seq: 12, handoff: { by: 'rvP' } })];
  assert.strictEqual(lineOf(reportOf(tasks, [entry('A')]), 'A').reviews, 'refuted by rvP, held by rvP', 'without the record the line is as it was');
  assert.strictEqual(lineOf(reportOf(tasks, [entry('A', { state: 'refuted', review_id: 'R-A' })]), 'A').reviews, 'refuted by rvP, held by rvP; merged while refuted by R-A');
});

test('merged while the earlier hold did not cover a fix with no review: said as the fix, not as a pending review', () => {
  const r = reportOf([work('A'), review('R-A', 'A')], [entry('A', { state: 'pending', review_id: 'R-A', unreviewed_fix: 'F1' })]);
  assert.strictEqual(lineOf(r, 'A').reviews, 'held by rv; merged while its fix F1 had no review');
});

test('merged while refuted and still refuted now: nothing to add', () => {
  const tasks = [work('A', { review: { review_id: 'R-A', state: 'refuted' } }), review('R-A', 'A', { results: verdict('refuted') })];
  assert.strictEqual(lineOf(reportOf(tasks, [entry('A', { state: 'refuted', review_id: 'R-A' })]), 'A').reviews, 'refuted by rv');
});

test('where the record and the reviews now agree, the line is as it was; a record that held is not repeated', () => {
  const r = reportOf([work('A', { review: null }), work('B'), review('R-B', 'B')], [entry('A', { state: null, review_id: null }), entry('B', { state: 'holds', review_id: 'R-B' })]);
  assert.deepStrictEqual(lineOf(r, 'A'), { id: 'A', ended: 'merged', reviews: 'no review' });
  assert.deepStrictEqual(lineOf(r, 'B'), { id: 'B', ended: 'merged', reviews: 'held by rv' });
});

test('a carried entry (not merged by this row) is not a record', () => {
  const r = reportOf([work('A'), review('R-A', 'A')], [{ ...entry('A', { state: null, review_id: null }), by_this_call: false }]);
  assert.strictEqual(lineOf(r, 'A').reviews, 'held by rv');
});
