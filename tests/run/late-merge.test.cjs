'use strict';
require('../helpers/tmp.cjs');
// late-merge.test.cjs — a merge step that a crash cut off, and the orchestrator merges the work before, during or after the pass that ends the step (late-merge.cjs).
// Real store, executor, watcher and git; the order of events is fixed by the calls and by a gate in the merge.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { deadPid } = require('../helpers/dead-pid.cjs');
const PS = require('../../src/core/policy-stamp.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const RED = { checks: M.FAIL.commands };

// A work its review holds, whose integrate step was claimed by a process that is gone. `merge`: the orchestrator's integrate; `end`: a pass and what it says.
async function cut(fn) {
  const e = await M.env({ label: 'late-merge' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    const work = (text) => { write(wt, 'a.txt', text); commit(wt, text.trim()); };
    work('one\n');
    await M.handBack(e, 'build-a', t, undefined, wt);
    const { review } = await M.reviewed(e, t, 'a', 'holds');
    await e.h.policy.claim({ claimant_pid: deadPid(), step: 'integrate', trigger: await M.tref(e, review.id), task_id: t.id });
    const merge = (more = {}) => e.orch.integration.merge({ task_ids: [t.id], ...more });
    const end = async () => { await e.tick(); const w = await e.poll(); return [M.stepsOf(e)[0].outcome, w.map((x) => x.exception || x.event), (await M.halted(e)).size]; };
    await fn({ e, t, wt, work, merge, end });
  } finally { PS.setHooksForTest(null); await e.close(); }
}
const QUIET = ['superseded', ['policy_done'], 0] /* only the wake that all work is done */, TOLD = ['exception', ['E8'], 1];

test('merged before the pass: the step is superseded by that merge, with no wake and no halt', () => cut(async ({ e, merge, end }) => {
  const m = await merge();
  assert.strictEqual(m.passed, true);
  assert.deepStrictEqual(await end(), QUIET);
  assert.strictEqual(M.stepsOf(e)[0].row_ref, `integration:${m.id}`);
}));

test('merging during the pass: the step is left open, and the result of the merge ends it', () => cut(async ({ merge, end }) => {
  let go, there; const gate = new Promise((r) => { go = r; }), reached = new Promise((r) => { there = r; });
  PS.setHooksForTest({ at: async (p) => { if (p === 'merge.beforeRecord') { there(); await gate; } } });
  const merging = merge();
  await reached;
  assert.deepStrictEqual(await end(), ['started', [], 0]);
  go(); await merging;
  assert.deepStrictEqual(await end(), QUIET);
}));

test('merged after the pass: the orchestrator was told, and its merge lifts the halt', () => cut(async ({ e, merge, end }) => {
  assert.deepStrictEqual(await end(), TOLD);
  await merge(); await e.poll();
  assert.strictEqual((await M.halted(e)).size, 0);
}));

test('a merge whose checks failed does not count, also after one that passed', () => cut(async ({ e, merge, end }) => {
  await merge();
  assert.strictEqual((await merge(RED)).passed, false);
  await end();
  assert.strictEqual(M.stepsOf(e)[0].outcome, 'exception');
}));

test('the work has moved on since the merge: judged again at a newer commit, or with a fix that is not merged', () => cut(async ({ e, t, wt, work, merge, end }) => {
  const LM = require('../../src/run/late-merge.cjs');
  await merge();
  const read = async () => { const tasks = await M.rowsOf(e); return LM.of((await e.h.policy.list({})).rows[0], tasks, new Map(tasks.map((x) => [x.id, x])), (await e.h.integration.list({})).integrations); };
  assert.ok((await read()).by, 'the merge carries the work');
  const fix = await e.orch.task.create({ spec: 'a fix', repairs: t.id, tree_of: t.id, acceptance: M.PASS });
  assert.strictEqual(await read(), null, 'a fix is open');
  work('two\n');
  await M.handBack(e, 'build-b', fix, undefined, wt);
  assert.strictEqual(await read(), null, 'the fix is done and its commit is on no merge');
  assert.strictEqual((await end())[0], 'exception');
}));
