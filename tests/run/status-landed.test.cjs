'use strict';
require('../helpers/tmp.cjs');
// status-landed.test.cjs — a work whose conflict was repaired by a fix task that was merged is merged: the core's per-task integration fact says so (integration-state.cjs, `via_fix`),
// and so every reader of that fact does the same: the dependency gate and the build step's `from_run` (the dependent's tree is cut from the integration branch, with the work in it),
// the integrate offer, the done wake, and the reader's `blocked_by`. Also the receipts hand-back line and the read-batch retry.

const { test } = require('node:test');
const assert = require('node:assert');

const S = require('../../src/core/integration-state.cjs');
const GF = require('../../src/run/gate-facts.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const DW = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { retry } = require('../../src/cli/read-retry.cjs');

const RUN = 'run1';
const INTO = `belay/integrate/${RUN}`;
const PLAN = { build: { worker: 'b1' }, integrate: 'on_hold', fix: 'builder', review: { worker: 'rv' } };
const tree = (branch) => ({ repo: 'C:/r', path: `C:/r.worktrees/${branch}`, branch });
const snapOf = (tasks, integrations, o = {}) => ({ runId: RUN, run: { id: RUN, ended_at: null, paused_at: null }, now: 1e12, tasks, integrations, steps: [], failures: [], rounds: { caps: RF.capsOf({}) }, maxBuilds: 4, ...o });

// The rows of the paid run in miniature: `today` conflicted, its conflict fix (a task on today's branch) was merged by the plan's retry, whose entry for `today` has covers [fix] only
// (the fix rebased the branch, so today's judged commit is not an ancestor of the merged head).
function rows() {
  const wt = tree('belay/today');
  const work = { id: 'today', state: 'done', worktree: wt, results: { evaluated_at: 10 } };
  const fix = { id: 'fix-today', state: 'done', repairs: 'today', worktree: wt, results: { evaluated_at: 20 } };
  const conflict = { id: 'i1', run_id: RUN, seq: 1, state: 'conflict', into_branch: INTO, written_at: 15, task_ids: ['today'], merged: [], conflict: { task_id: 'today' }, acted_by: 'policy' };
  const retryRow = { id: 'i2', run_id: RUN, seq: 2, state: 'evaluated', into_branch: INTO, written_at: 30, head_sha: 'h2', passed: true, acted_by: 'policy', task_ids: ['today', 'fix-today'], merged: [{ task_id: 'today', covers: ['fix-today'] }, { task_id: 'fix-today', covers: ['fix-today'] }], checks: [{ argv: ['t'], task_ids: ['today', 'fix-today'], passed: true }] };
  return { work, fix, ix: [retryRow, conflict] }; // newest first
}
function runRows() {
  const { work, fix, ix } = rows();
  const wt = { ...work, run_id: RUN, seq: 1, policy: PLAN, policy_rev: 1, review: { state: 'holds', review_id: 'rw' }, depends_on: [], integration: S.ofTask(work, ix, [fix]) };
  const fx = { ...fix, run_id: RUN, seq: 2, policy: PLAN, policy_rev: 1, review: null, integration: S.ofTask(fix, ix, [work]) };
  const rw = { id: 'rw', run_id: RUN, state: 'done', seq: 3, acceptance: { verdict: true }, depends_on: ['today'], results: { trigger: 'release' }, review: null };
  return { wt, fx, rw, ix };
}

test('core: a work landed through a merged fix of it on its branch is merged, via the fix; a fix on another branch, an empty entry and a non-fix peer are not', () => {
  const { work, fix, ix } = rows();
  const f = S.ofTask(work, ix, [fix]);
  assert.deepStrictEqual([f.state, f.via, f.via_fix, f.passed], ['merged', 'fix-today', true, true]);
  assert.strictEqual(S.ofTask(work, ix, []).state, 'conflict', 'a fix on another branch is not a peer: it landed nothing of the work');
  const empty = [{ ...ix[0], merged: ix[0].merged.map((m) => ({ ...m, empty: true })) }, ix[1]];
  assert.strictEqual(S.ofTask(work, empty, [fix]).state, 'conflict');
  assert.strictEqual(S.ofTask(work, ix, [{ ...fix, repairs: null }]).state, 'conflict', 'a peer that is not a fix of the work still needs `covers`');
});

test('the readers all see the work as merged: the dependent is built from the run branch, integrate is not offered, the reader has nothing to say', () => {
  const { wt, fx, rw, ix } = runRows();
  const c = { id: 'c', run_id: RUN, state: 'open', seq: 9, depends_on: ['today'], lease: null, policy: PLAN, policy_rev: 1, acceptance: null, integration: null, review: null };
  const snap = snapOf([wt, fx, rw, c], ix);
  const out = due(snap);
  const build = out.find((d) => d.step === 'build' && d.task_id === 'c');
  assert.ok(build, 'the dependent is built');
  assert.strictEqual(build.from_run, true, 'its tree is cut from the integration branch, with the work in it');
  assert.ok(!out.some((d) => d.step === 'integrate' && d.task_id === 'today'), 'integrate is not offered for a work that is merged');
  assert.strictEqual(GF.blockedBy(snap).get('c').code, 'ready');
  assert.ok(!GF.blockedBy(snap).has('today'), 'nothing holds its merge');
  assert.ok(PW.mergedOk(wt));
});

test('the done wake fires for a run whose only work landed through its fix', () => {
  const { wt, fx, rw, ix } = runRows();
  const d = DW.doneOf(snapOf([wt, fx, rw], ix), []);
  assert.ok(d && /implementation done/.test(d.text), JSON.stringify(d));
});

test('receipts: a builder that handed back by release says so', () => {
  const { handoffLines } = require('../../src/cli/cmd-receipts.cjs');
  const lines = handoffLines({ verdict: null, by: 'bld-1', at: 1794383989347, result: null });
  assert.match(lines[0], /^  handoff by release; no structured result given  by bld-1  at 2026-11-11T/);
  assert.match(handoffLines({ verdict: null, by: 'b', at: 1, result: { branch: 'x', head: 'y' } })[0], /^  handoff by release; result fields: branch, head  by b/);
  assert.match(handoffLines({ verdict: 'holds', by: 'rv', at: 1, result: { verdict: 'holds' } })[0], /^  handoff "holds"  by rv/);
});

test('a plan-spawned builder of a work that landed through its fix is retired; one whose work did not land, or whose fix failed its checks, is not', () => {
  const { workFinished } = require('../../src/run/policy-exec.cjs');
  const { wt, ix } = runRows();
  assert.strictEqual(workFinished(wt, PLAN), true, 'the work is merged through its fix: its builder is no longer needed');
  const { work, fix, ix: rows0 } = rows();
  const conflicted = { ...wt, integration: S.ofTask(work, [rows0[1]], [fix]) }; // only the conflict row: nothing landed
  assert.strictEqual(workFinished(conflicted, PLAN), false);
  const red = rows0.map((r, i) => (i === 0 ? { ...r, passed: false, checks: [{ argv: ['t'], task_ids: ['today', 'fix-today'], passed: false }] } : r));
  const failed = { ...wt, integration: S.ofTask(work, red, [fix]) };
  assert.strictEqual(failed.integration.state, 'merged');
  assert.strictEqual(workFinished(failed, PLAN), false, 'merged through a fix whose checks failed: the builder is still needed');
  assert.ok(ix.length);
});

test('a read batch whose owner stops between two reads is taken again once; any other failure is not retried', async () => {
  let calls = 0;
  assert.strictEqual(await retry(async () => { calls += 1; if (calls === 1) throw Object.assign(new Error('lost'), { code: 'E_OWNER_LOST' }); return 'ok'; }), 'ok');
  assert.strictEqual(calls, 2);
  let other = 0;
  await assert.rejects(retry(async () => { other += 1; throw Object.assign(new Error('x'), { code: 'E_INTERNAL' }); }), /x/);
  assert.strictEqual(other, 1);
  let twice = 0;
  await assert.rejects(retry(async () => { twice += 1; throw Object.assign(new Error('lost'), { code: 'E_OWNER_LOST' }); }), /lost/);
  assert.strictEqual(twice, 2, 'once, not for ever');
});
