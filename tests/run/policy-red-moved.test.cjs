'use strict';
require('../helpers/tmp.cjs');
// policy-red-moved.test.cjs — the red hold is read from the newest integration row that MOVED the branch's head. A later row that ended `failed` or in a `conflict` (the merge was aborted and
// the head is where it was), or that added nothing (head equal to base), does not lift it: other work would be merged onto the still-red head, fail there, and an innocent builder would be blamed.
// A later GREEN evaluated merge does clear it. The status view's gate (build-gate.cjs) reads the same redOf and blamedOf.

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
const I1 = { id: 'I1', seq: 10, run_id: RUN, acted_by: 'policy', into_branch: BRANCH, state: 'evaluated', passed: false, head_sha: 'h1', base_sha: 'h0', task_ids: ['A'], checks: [{ argv: ['node', '--test', 'a.test.cjs'], task_ids: ['A'], passed: false, exit_code: 1 }] };
const I2 = (extra) => ({ id: 'I2', seq: 11, run_id: RUN, into_branch: BRANCH, task_ids: ['A'], ...extra });
const gate = (integrations) => {
  const rf = RF.ctxOf({ runId: RUN, tasks, steps: [], failures: [], caps: { max: 2, hard: null }, integrations });
  const red = RF.redOf(rf, planFor);
  const blk = BG.mergeBlock(B, { byId, runId: RUN, ints: new Map(), rf, mf: null, merging: null, red, RF, repairsHead: () => false });
  return { red: red ? red.root : null, blamed: RF.blamedOf(rf), code: blk ? blk.code : null };
};

test('one red integration holds the other work and blames A', () => {
  assert.deepStrictEqual(gate([I1]), { red: 'A', blamed: 'A', code: 'branch_red' });
});

for (const [name, row] of [
  ['failed (a git error on the retry)', I2({ acted_by: 'policy', state: 'failed', passed: null, checks: null, error: { code: 'E_GIT' } })],
  ['a conflict of the plan\'s retry', I2({ acted_by: 'policy', state: 'conflict', passed: false, conflict: { task_id: 'A', files: ['x'] } })],
  ['a conflict of a merge the orchestrator made by hand', I2({ acted_by: null, state: 'conflict', passed: false, task_ids: ['X'], conflict: { task_id: 'X', files: ['x'] } })],
  ['an evaluated merge that added nothing (head equals base)', I2({ acted_by: 'policy', state: 'evaluated', passed: true, head_sha: 'h1', base_sha: 'h1', checks: [] })],
]) {
  test(`a newer row that did not move the head does not lift the red hold: ${name}`, () => {
    assert.deepStrictEqual(gate([I1, row]), { red: 'A', blamed: 'A', code: 'branch_red' });
  });
}

test('a later GREEN evaluated merge that moved the head clears it', () => {
  assert.deepStrictEqual(gate([I1, I2({ acted_by: 'policy', state: 'evaluated', passed: true, head_sha: 'h2', base_sha: 'h1', checks: [{ argv: ['node', '--test', 'a.test.cjs'], task_ids: ['A'], passed: true }] })]), { red: null, blamed: null, code: null });
});

test('a later RED merge that moved the head decides: it blames its own work', () => {
  const r = gate([I1, I2({ acted_by: 'policy', state: 'evaluated', passed: false, head_sha: 'h2', base_sha: 'h1', task_ids: ['A', 'B'], checks: [{ argv: ['node', '--test', 'b.test.cjs'], task_ids: ['B'], passed: false, exit_code: 1 }] })]);
  assert.strictEqual(r.blamed, 'B');
});

test('a failed retry that names the blamed work does not supersede its failure (no fix_checks is lost)', () => {
  const rf = RF.ctxOf({ runId: RUN, tasks, steps: [], failures: [], caps: { max: 2, hard: null }, integrations: [I1, I2({ acted_by: 'policy', state: 'failed', passed: null, checks: null })] });
  const m = RF.mergeAction(rf.integrations[0], rf, planFor);
  assert.ok(m && m.step === 'fix_checks', JSON.stringify(m));
});
