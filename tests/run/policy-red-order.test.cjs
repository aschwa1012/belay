'use strict';
require('../helpers/tmp.cjs');
// policy-red-order.test.cjs — the red hold orders integrations by when they began (`began_seq`), not by row `seq`: removing an older merge's tree
// appends a row for it (later seq, earlier began_seq), and that must not bring its red back over a later green merge.

const { test } = require('node:test');
const assert = require('node:assert');
const RF = require('../../src/run/policy-rounds.cjs');
const BG = require('../../src/run/build-gate.cjs');

const RUN = 'run-red';
const BRANCH = `belay/integrate/${RUN}`;
const plan = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const A = { id: 'A', seq: 1, run_id: RUN, state: 'done', policy: plan, policy_rev: 1, depends_on: [], handoff: { by: 'bA', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RA' }, integration: { state: 'merged', id: 'I1', passed: false } };
const RA = { id: 'RA', seq: 2, run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['A'], handoff: { by: 'rA', at: 3 }, results: rel(4) };
const B = { id: 'B', seq: 3, run_id: RUN, state: 'done', policy: plan, policy_rev: 1, depends_on: [], handoff: { by: 'bB', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RB' }, integration: null };
const RB = { id: 'RB', seq: 4, run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: ['B'], handoff: { by: 'rB', at: 3 }, results: rel(4) };
const tasks = [A, RA, B, RB];
const byId = new Map(tasks.map((t) => [t.id, t]));
const planFor = (t) => (t.policy ? { plan: t.policy, rev: 1 } : null);
const old = (extra) => ({ id: 'I1', run_id: RUN, acted_by: 'policy', into_branch: BRANCH, state: 'evaluated', passed: false, head_sha: 'h1', base_sha: 'h0', task_ids: ['A'], checks: [{ argv: ['node', '--test', 'a.test.cjs'], task_ids: ['A'], passed: false }], ...extra });
const green = (extra) => ({ id: 'I2', run_id: RUN, acted_by: 'policy', into_branch: BRANCH, state: 'evaluated', passed: true, head_sha: 'h2', base_sha: 'h1', task_ids: ['A'], checks: [], ...extra });
const gate = (integrations) => {
  const rf = RF.ctxOf({ runId: RUN, tasks, steps: [], failures: [], caps: { max: 2, hard: null }, integrations });
  const red = RF.redOf(rf, planFor);
  return { red: red ? red.root : null, blamed: RF.blamedOf(rf) };
};

test('an older red integration re-written after a newer green one (later seq, earlier began_seq) raises no red hold', () => {
  assert.deepStrictEqual(gate([old({ seq: 20, began_seq: 1 }), green({ seq: 11, began_seq: 2 })]), { red: null, blamed: null });
});

test('control: ordered by seq alone the same rows would read red (the defect), and without began_seq the seq order still holds', () => {
  assert.deepStrictEqual(gate([old({ seq: 10 }), green({ seq: 11 })]), { red: null, blamed: null });
  assert.strictEqual(gate([green({ seq: 10 }), old({ seq: 11 })]).red, 'A');
});

test('a genuinely newest red integration still holds, whatever the row seqs say', () => {
  assert.deepStrictEqual(gate([green({ seq: 20, began_seq: 1 }), old({ seq: 11, began_seq: 2 })]), { red: 'A', blamed: 'A' });
});
