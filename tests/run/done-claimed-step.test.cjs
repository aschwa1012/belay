'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-claimed-step.test.cjs — a finished run is held from its done wake by nothing the executor can still do. due() lists a step whose claim
// already ended (here fix_checks, an exception the orchestrator answered by making the fix itself); only the executor drops it (build-gate.cjs
// claimedMap). The done wake read it as work still due, so a run whose every task was reviewed, merged and checked never said it was done
// (the real run's review-attack: a red merge, a refused fix_checks, a hand-made fix merged by a later integration that names the fix, not the work).

const { test } = require('node:test');
const assert = require('node:assert');
const { doneOf } = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const own = `belay/integrate/${RUN}`;
const res = { trigger: 'release', executable: true, passed: true, checks: [], evaluated_at: 5 };
const A = { id: 'A', seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, handoff: { by: 'b1', at: 4 }, review: { review_id: 'RA', state: 'holds' }, integration: { state: 'merged', passed: true, checks_passed: true }, results: res };
const RA = { id: 'RA', seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: null, lease: null, acceptance: { verdict: true }, handoff: { by: 'rv' }, results: { ...res, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
const F = { id: 'A-fix-1', seq: 12, written_by: 'orchestrator', written_at: 200, acted_by: null, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: 'A', lease: null, acceptance: { commands: [] }, handoff: { by: 'b1', at: 6 }, integration: { state: 'merged', passed: true, checks_passed: true }, results: res };
const red = { id: 'i1', seq: 9, run_id: RUN, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: own, task_ids: ['A'], checks: [{ passed: false, argv: ['npm', 'test'] }], head_sha: 'aaaaaaaaaaaa' };
const green = { id: 'i2', seq: 12, run_id: RUN, state: 'evaluated', passed: true, acted_by: null, into_branch: own, task_ids: ['A-fix-1'], head_sha: 'bbbbbbbbbbbb' }; // names the fix, never A itself
const claim = (outcome) => ({ seq: 1, run_id: RUN, task_id: 'A', step: 'fix_checks', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 9, outcome, error: outcome === 'exception' ? 'the task could not be assigned: E_FILES_OVERLAP' : null, at: 100, finished_at: 101 });
const snap = (steps) => ({ runId: RUN, tasks: [A, RA, F], integrations: [red, green], steps, rounds: { caps: require('../../src/run/policy-rounds.cjs').capsOf({}) } });

test('B: due() lists the answered fix_checks, and the done wake does not wait for it', () => {
  const s = snap([claim('exception')]);
  const { due } = require('../../src/run/policy-exec.cjs');
  assert.deepStrictEqual(due({ runId: RUN, tasks: s.tasks, integrations: s.integrations, steps: s.steps, rounds: s.rounds }).map((c) => c.step), ['fix_checks'], 'the premise: due() still lists it');
  const ex = PW.derive(s);
  assert.strictEqual(PW.haltedIds(ex, s.tasks).size, 0, 'the premise: the orchestrator\'s fix answered the halt');
  const d = doneOf(s, ex);
  assert.ok(d, 'done');
  assert.strictEqual(d.key, 'i2@bbbbbbbb#1d9d29', 'the newest integration id, its head sha (8), and a hash of the three task ids');
});

test('B: a fix_checks nobody has claimed is still work due, and a claim in flight still holds the done wake', () => {
  assert.strictEqual(doneOf(snap([]), PW.derive(snap([]))), null, 'no claim: the executor will take it');
  assert.strictEqual(doneOf(snap([claim('started')]), []), null, 'a claim in flight');
});
