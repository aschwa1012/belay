'use strict';
// integration-budget-kill.test.cjs — a merge check the integrate call's shared budget ended (or never started) is recorded as `not_finished`, which is neither
// passed nor failed: the head is not checked, no fix task or round is made for it, and every reader of the row says so. A command that exceeds its OWN timeout,
// or exits non-zero in time, is still a failure with its fix round. Short budgets come from rerun()'s `until` seam; no sleeps, no load.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sandbox, cleanup } = require('./helpers.cjs');
const { rerun } = require('../../src/core/methods-integration.cjs');
const IC = require('../../src/core/integration-checks.cjs');
const IS = require('../../src/core/integration-state.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const DW = require('../../src/run/done-wake.cjs');
const { due } = require('../../src/run/policy-exec.cjs');

let dir, tree;
before(() => { dir = sandbox(); tree = path.join(dir, 'tree'); fs.mkdirSync(tree, { recursive: true }); });
after(() => cleanup(dir));

const node = (code) => [process.execPath, '-e', code];
const hang = node('setTimeout(() => {}, 20000)');
const ok = node('0');
const label = (argv) => require('../../src/core/check-dedup.cjs').label(argv, 100);

test('a passing check the shared budget kills, and the commands after it, are not finished: never passed, never failed', async () => {
  const out = await rerun([], tree, () => null, 'h', null, [{ argv: hang, timeout_ms: 600000 }, { argv: ok }, { argv: node('process.exit(1)') }], Date.now() + 1500);
  assert.deepStrictEqual(out.map((c) => [c.passed, c.not_finished === true]), [[null, true], [null, true], [null, true]]);
  assert.strictEqual(out[0].timed_out, true);
  assert.ok(out[0].budget_capped_ms > 0);
  assert.match(out[1].not_run, /share a budget/);
  assert.strictEqual(IC.headPassed(out), null, 'the head is not checked');
  assert.strictEqual(IC.unfinishedOf(out).length, 3);
});

test('a command that exceeds its OWN timeout, or exits non-zero in time, is a failure, not unfinished', async () => {
  const out = await rerun([], tree, () => null, 'h', null, [{ argv: hang, timeout_ms: 300 }, { argv: node('process.exit(3)') }], Date.now() + 60000);
  assert.deepStrictEqual(out.map((c) => [c.passed, c.not_finished]), [[false, undefined], [false, undefined]]);
  assert.strictEqual(out[0].timed_out, true);
  assert.strictEqual(IC.headPassed(out), false);
});

test('the head is red when a check really failed, even beside one that did not finish; green only when every check passed', () => {
  const fail = { argv: ['x'], passed: false }, un = { argv: ['y'], passed: null, not_finished: true }, pass = { argv: ['z'], passed: true };
  assert.strictEqual(IC.headPassed([un, fail]), false);
  assert.strictEqual(IC.headPassed([un, pass]), null);
  assert.strictEqual(IC.headPassed([pass, pass]), true);
  assert.strictEqual(IC.headPassed([]), null);
});

const unfinishedCheck = { argv: node('slow'), task_ids: ['X'], passed: null, not_finished: true };
const failedCheck = { argv: node('red'), task_ids: ['X'], passed: false, exit_code: 1 };
const rowOf = (checks, over = {}) => ({ id: 'i1', run_id: 'r1', seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', head_sha: 'abc', base_sha: 'aaa', task_ids: ['X'], merged: [{ task_id: 'X', sha: 'abc', covers: ['X'] }], checks, passed: IC.headPassed(checks), written_at: 40, ...over });

test('the task fact names the unfinished check and is neither passed nor failed', () => {
  const task = { id: 'X', state: 'done', worktree: { branch: 'b' }, results: { evaluated_at: 10 } };
  const fact = IS.ofTask(task, [rowOf([unfinishedCheck])]);
  assert.strictEqual(fact.state, 'merged');
  assert.strictEqual(fact.passed, null);
  assert.deepStrictEqual(fact.checks_unfinished, [label(unfinishedCheck.argv)]);
  const mixed = IS.ofTask(task, [rowOf([unfinishedCheck, failedCheck])]);
  assert.strictEqual(mixed.passed, false, 'a real failure still makes it red');
  const top = IS.ofTask(task, [rowOf([{ ...unfinishedCheck, source: 'integrate', task_ids: [] }])]);
  assert.strictEqual(top.checks_passed, undefined, 'an integrate-level check that did not finish is not checks_passed, true or false');
  assert.strictEqual(top.checks_unfinished.length, 1);
});

test('readers of the task fact do not count an unfinished head as landed', () => {
  assert.strictEqual(PW.mergedOk({ integration: { state: 'merged', passed: null, checks_unfinished: ['slow'] } }), false);
  assert.strictEqual(PW.mergedOk({ integration: { state: 'merged', passed: true } }), true);
});

const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const snapOf = (i) => {
  const X = T('X', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed: i.passed, ...(i.checks_unfinished ? { checks_unfinished: i.checks_unfinished } : {}) } });
  const RX = T('RX', { seq: 6, state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  return { runId: 'r1', tasks: [X, RX], integrations: [i], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } };
};

test('the plan makes no fix task for a check that did not finish, wakes the orchestrator naming it, and does not call the run done', () => {
  const i = { ...rowOf([unfinishedCheck]), checks_unfinished: [label(unfinishedCheck.argv)] };
  const snap = snapOf(i);
  const rf = RF.ctxOf({ ...snap, caps: snap.rounds.caps });
  assert.strictEqual(RF.mergeAction(i, rf, () => ({ plan: PLAN, rev: 1 })), null, 'no fix_checks step');
  assert.deepStrictEqual(due(snap).filter((c) => /^fix_/.test(c.step)), []);
  assert.deepStrictEqual(PW.derive(snap).map((e) => e.exception), [], 'the plan re-checks it alone first (rerun_merge): no wake yet');
  assert.deepStrictEqual(due(snap).filter((c) => c.step === 'rerun_merge').length, 1);
  snap.steps = [{ seq: 50, run_id: 'r1', step: 'rerun_merge', task_id: 'X', outcome: 'done', row_ref: 'integration:i2', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 35 }]; // the re-check ran and did not finish either
  const ev = PW.derive(snap);
  assert.deepStrictEqual(ev.map((e) => e.exception), ['E13']);
  const text = PW.wakeOf(ev[0]).text;
  assert.match(text, /(Merge checks did not finish|Unfinished merge checks)/);
  assert.match(text, /node(.exe)? -e slow/);
  assert.doesNotMatch(text, /Halted|narrow|[Hh]alts nothing/, 'work after an unchecked head waits: the wake does not say nothing is held');
  assert.match(text, /[Hh]ead unchecked.*integrate again/);
  assert.strictEqual(DW.doneOf(snap), null, 'the head is not checked: the run is not done');
});

test('a check that really failed still gets its fix round, and the fix task lists only commands that failed', () => {
  const i = rowOf([unfinishedCheck, failedCheck]);
  const snap = snapOf(i);
  const rf = RF.ctxOf({ ...snap, caps: snap.rounds.caps });
  const m = RF.mergeAction(i, rf, () => ({ plan: PLAN, rev: 1 }));
  assert.strictEqual(m.step, 'fix_checks');
  const spec = RF.mergeSpec(m, 'r1');
  assert.match(spec, /node(.exe)? -e red exit 1/);
  assert.doesNotMatch(spec, /slow/, 'the command that did not finish is not listed as a failure');
  assert.ok(!PW.derive(snap).some((e) => e.exception === 'E13'), 'a red head is the fix round\'s, not the unfinished wake');
});
