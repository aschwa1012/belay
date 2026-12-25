'use strict';
require('../helpers/tmp.cjs');
// policy-lift-own-branch.test.cjs: a failed merge-side step (integrate, fix_conflict, fix_checks, fix_commit) is lifted by a later PASSING merge that puts the work on
// the run's own integration branch. A passing merge into any other branch (another branch of the run, a user branch awaiting approval) leaves the run's head as it
// was, so it lifts nothing, and the halt stays for the close to name. Rows are seeded as the run manager and the core write them (no model, no process).

const test = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1';
const OWN = `belay/integrate/${RUN}`;
const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
let seq = 100;
const task = (id, over = {}) => ({ id, seq: seq++, run_id: RUN, state: 'done', policy: PLAN, depends_on: [], repairs: null, results: { trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [] }, handoff: { by: 'w1', at: 10 }, lease: null, review: { state: 'holds', review_id: 'R' }, integration: null, written_at: 50, ...over });
const stepRow = (step, error) => ({ seq: 3, run_id: RUN, task_id: 'W', step, trigger_table: 'task', trigger_id: 'R', trigger_seq: 9, outcome: 'exception', error, at: 60, finished_at: 61 });
const merged = (id) => [{ task_id: id, branch: `belay/${id}`, sha: 'abc', already: false, by_this_call: true, empty: false }];
const integ = (into, over = {}) => ({ id: `i-${into}`, run_id: RUN, seq: 200, began_seq: 200, state: 'evaluated', into_branch: into, acted_by: null, passed: true, merged: merged('W'), task_ids: ['W'], checks: [], written_at: 100, ...over });
const snap = (step, ints) => ({ runId: RUN, tasks: [task('W')], integrations: ints, steps: [step], failures: [] });
const e8 = (s) => PW.derive(s).filter((e) => e.exception === 'E8');
const haltedAfter = (s) => PW.haltedIds(PW.derive(s), s.tasks);

for (const stepName of ['integrate', 'fix_conflict', 'fix_checks', 'fix_commit']) {
  for (const [label, error] of [['an ordinary failure', 'E_GIT: the merge failed'], ['an E_RED_HEAD', 'E_RED_HEAD: i0 abc1234 W']]) {
    test(`${stepName}, ${label}: a passing merge into the run's own branch lifts it; one into another branch does not`, () => {
      const step = stepRow(stepName, error);
      const own = snap(step, [integ(OWN)]);
      assert.deepStrictEqual(e8(own).map((e) => !!e.lifted), [true], 'the run\'s own branch: lifted, as before');
      assert.ok(!haltedAfter(own).has('W'), 'and nothing is halted');
      for (const into of ['belay/other-run-branch', 'main', 'feature/user-branch']) {
        const other = snap(step, [integ(into)]);
        assert.deepStrictEqual(e8(other).map((e) => !!e.lifted), [false], `a passing merge into ${into} lifts nothing`);
        assert.ok(haltedAfter(other).has('W'), `${into}: the work stays halted, so the close still names it`);
      }
      const red = snap(step, [integ(OWN, { passed: false })]);
      assert.deepStrictEqual(e8(red).map((e) => !!e.lifted), [false], 'a merge into the own branch that is still red lifts nothing');
      const unfinished = snap(step, [integ(OWN, { passed: null })]);
      assert.deepStrictEqual(e8(unfinished).map((e) => !!e.lifted), [false], 'nor one whose checks did not finish');
    });
  }
}

test('a merge cut short with its process: the merge made again lifts it, also when it finds the work on the branch already', () => {
  const again = [integ(OWN, { merged: [{ ...merged('W')[0], already: true, by_this_call: false }] })];
  for (const [step, how] of [['integrate', 'integration:i0, the merge, ended'], ['rerun_merge', 'integration:i0, the merge, ended'], ['rerun_merge', 'the adapter ended and wrote nothing']]) {
    assert.deepStrictEqual(e8(snap(stepRow(step, `interrupted: ${how}: call integrate again`), again)).map((e) => !!e.lifted), [true], step);
  }
  assert.deepStrictEqual(e8(snap(stepRow('integrate', 'E_GIT: x'), again)).map((e) => !!e.lifted), [false], 'any other failure needs the work to land');
});

test('the lift needs the merge to come after the step, as before', () => {
  const s = snap(stepRow('integrate', 'E_GIT: x'), [integ(OWN, { written_at: 40 })]);
  assert.deepStrictEqual(e8(s).map((e) => !!e.lifted), [false]);
});

// The end of a run removes the merge's worktree and writes its row again: `written_at` is then the removal's, `outcome_at` still says when the merge ended.
test('a green merge from before the failed step does not lift it once its worktree is removed; one from after it still does', () => {
  const after = (over) => snap(stepRow('integrate', 'E_GIT: x'), [integ(OWN, { written_at: 500, removed_at: 500, ...over })]);
  assert.deepStrictEqual(e8(after({ outcome_at: 40 })).map((e) => !!e.lifted), [false]);
  assert.ok(haltedAfter(after({ outcome_at: 40 })).has('W'), 'the work stays halted');
  assert.deepStrictEqual(e8(after({ outcome_at: 100 })).map((e) => !!e.lifted), [true]);
});

test('a task made after its dependency had landed raises no wake once that merge\'s worktree is removed', () => {
  const next = task('N', { state: 'open', depends_on: ['W'], results: null, handoff: null, review: null, policy: { ...PLAN, build: null }, written_at: 70 });
  const W = task('W', { integration: { state: 'merged', id: `i-${OWN}`, into: OWN, passed: true } });
  const wakes = (over) => PW.derive({ runId: RUN, tasks: [W, next], integrations: [integ(OWN, { outcome_at: 65, ...over })], steps: [], failures: [], revisions: [{ id: 'N', seq: 90, written_at: 70, policy_rev: 1 }] }).filter((e) => e.exception === 'E1').length;
  assert.strictEqual(wakes({ written_at: 65 }), 0, 'the orchestrator knew that it was ready');
  assert.strictEqual(wakes({ written_at: 500, removed_at: 500 }), 0);
  assert.strictEqual(wakes({ written_at: 90, outcome_at: 90 }), 1, 'landed after the task was made');
});
