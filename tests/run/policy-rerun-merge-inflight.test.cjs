'use strict';
// A merge whose checks did not finish is re-checked by the plan (rerun_merge). While that step is claimed and waiting to run, the orchestrator is not woken to
// "run integrate again"; if the step ends without a newer merge row, the wake is raised. Pure functions over a snapshot: no store, no process.

require('../helpers/tmp.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const IC = require('../../src/core/integration-checks.cjs');

const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const un = { argv: ['node', 'slow'], task_ids: ['X'], passed: null, not_finished: true };
const row = (id, seq, checks) => ({ id, run_id: 'r1', seq, began_seq: seq, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', head_sha: `h${seq}`, base_sha: 'b', task_ids: ['X'], merged: [{ task_id: 'X' }], checks, passed: IC.headPassed(checks), written_at: seq });
const snap = (ints, steps = []) => {
  const X = T('X', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: ints[0].id } });
  const RX = T('RX', { seq: 6, state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  return { runId: 'r1', tasks: [X, RX], integrations: ints, steps, failures: [], rounds: { caps: { max: 2, hard: null } } };
};
const claim = (outcome) => ({ seq: 50, run_id: 'r1', step: 'rerun_merge', task_id: 'X', outcome, row_ref: null, trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 35, claimant_pid: process.pid });
const reruns = (s) => due(s).filter((c) => c.step === 'rerun_merge').length;
const wakes = (s) => PW.derive(s).map((e) => e.exception);

test('no claim yet: the re-check is due and nobody is woken', () => {
  const s = snap([row('i1', 30, [un])]);
  assert.strictEqual(reruns(s), 1);
  assert.deepStrictEqual(wakes(s), []);
});

test('claimed and waiting for a slot: not due again, and E13 does not wake', () => {
  const s = snap([row('i1', 30, [un])], [claim('started')]);
  assert.strictEqual(reruns(s), 0);
  assert.ok(!wakes(s).includes('E13'), 'woke the orchestrator while the re-check was in flight: ' + JSON.stringify(wakes(s)));
});

test('the re-check ended and left the head unfinished: the orchestrator is woken', () => {
  for (const outcome of ['done', 'failed']) {
    const s = snap([row('i1', 30, [un])], [claim(outcome)]);
    assert.strictEqual(reruns(s), 0, outcome);
    assert.ok(wakes(s).includes('E13'), `${outcome}: no E13 wake`);
  }
});
