'use strict';
require('../helpers/tmp.cjs');
// policy-conflict-rounds.test.cjs — a merge-conflict round (fix_conflict) is not a fix round: it does not count toward max_fix_rounds or fix_hard_cap, in the plan, in task.create
// and in the derived review, and it has its own bound, the run's max_conflict_rounds (default 3 per work task). Real core, real executor, real watcher.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const CF = require('../../src/core/conflict-fix.cjs');
const RF = require('../../src/run/policy-rounds.cjs');

const test = guarded(nodeTest);
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);

// a and b edit a.txt: b conflicts with a on the integration branch.
async function conflicting(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const edit = async (label, text) => {
    const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', text); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, label, 'holds');
    return { t, wt };
  };
  const a = await edit('a', 'from a\n');
  const b = await edit('b', 'from b\n');
  return { a: a.t, b: b.t, bTree: b.wt };
}
async function handBackFix(e, fixId) {
  const l = M.leaseOf(e, fixId);
  const w = await e.worker(l.holder);
  await w.lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
  return M.evaluate(e, fixId, true);
}
const reviewOf = async (e, id) => (await M.rowOf(e, id)).review;
const lastFix = (e) => e.raw("SELECT row_ref FROM policy_step WHERE step = 'fix_conflict' ORDER BY seq DESC LIMIT 1")[0].row_ref.slice(5);
// One conflict round that does not resolve the conflict: the builder commits something else, so the retried merge conflicts again.
async function unresolvedRound(e, b, bTree, n) {
  const out = await e.tick();
  assert.deepStrictEqual(names(out).filter((s) => s[0] !== 'integrate'), [['fix_conflict', b.id, 'done']], `round ${n}: ${JSON.stringify(M.stepsOf(e))}`);
  const fix = { id: lastFix(e) };
  write(bTree, `noise${n}.txt`, 'x\n'); commit(bTree, `noise ${n}`);
  assert.strictEqual((await handBackFix(e, fix.id)).state, 'done');
  await e.tick(); // the merge is retried with the fix in its unit, and conflicts again
  return fix;
}

test('three conflict rounds go past max_fix_rounds 2: none is a fix round; the fourth conflict is the conflict bound (E2 "Conflict bound 3/3"), and the views say so', async () => {
  const e = await M.env({ label: 'conflict-rounds', attach: { max_fix_rounds: 2 } });
  try {
    const { b, bTree } = await conflicting(e);
    assert.deepStrictEqual(names(await e.tick()).map((s) => s[0]), ['integrate', 'integrate'], 'a lands, b conflicts');
    assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E2'), [], 'no fix cap wake');
    for (const n of [1, 2, 3]) {
      await unresolvedRound(e, b, bTree, n);
      const rv = await reviewOf(e, b.id);
      assert.deepStrictEqual([rv.fix_rounds_used, rv.conflict_rounds_used, rv.max_fix_rounds, rv.max_conflict_rounds], [0, n, 2, 3], `after round ${n}`);
      if (n < 3) assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E2'), [], `round ${n}: no cap wake`);
    }
    // the third fix was merged again and conflicted again: the bound is reached
    assert.deepStrictEqual(names(await e.tick()).filter((s) => s[0] === 'fix_conflict'), [], 'no fourth conflict round');
    const w = M.expectOne((await e.poll()).filter((x) => x.exception === 'E2'), { exception: 'E2', field: 'fix', task_id: b.id, trigger: { table: 'integration', id: e.raw("SELECT id FROM integration WHERE state = 'conflict' ORDER BY seq DESC")[0].id }, key: e.raw("SELECT id FROM integration WHERE state = 'conflict' ORDER BY seq DESC")[0].id });
    assert.match(w.text, /Conflict bound 3\/3; integrate conflict: "a\.txt"/, w.text);
    assert.ok((await M.halted(e)).has(b.id), 'the task is halted');
    const rv = await reviewOf(e, b.id);
    assert.strictEqual(rv.conflict_rounds_left, 0);
    assert.deepStrictEqual([rv.rounds, rv.fix_rounds_used, rv.conflict_rounds_used], [0, 0, 3], 'rounds is the fix rounds, not the conflict fixes');
    assert.deepStrictEqual([rv.rounds_left, rv.fix_hard_cap_left], [2, null], 'rounds_left counts to max_fix_rounds; no hard cap, none left to name');
    assert.strictEqual(M.fixesOf(e, b.id).length, 3);
    assert.deepStrictEqual(M.fixesOf(e, b.id).map((f) => f.id.slice(b.id.length)).sort(), ['-conflict-1', '-conflict-2', '-conflict-3'], 'the fixes the plan made for a conflict are named -conflict-N, the ones the review counts as conflict rounds');
  } finally { await e.close(); }
});

test('max_conflict_rounds 1 bounds it at one, and 0 hands the first conflict to the orchestrator', async () => {
  for (const [bound, rounds] of [[1, 1], [0, 0]]) {
    const e = await M.env({ label: `conflict-bound-${bound}`, attach: { max_conflict_rounds: bound } });
    try {
      const { b, bTree } = await conflicting(e);
      await e.tick();
      for (let n = 1; n <= rounds; n++) await unresolvedRound(e, b, bTree, n);
      const w = (await e.poll()).filter((x) => x.exception === 'E2');
      assert.strictEqual(w.length, 1, JSON.stringify(w));
      assert.match(w[0].text, new RegExp(`Conflict bound ${bound}/${bound}; integrate conflict`), w[0].text);
    } finally { await e.close(); }
  }
});

test('two fix rounds spent on review fixes (cancelled, as they count) and two conflict rounds: the work is not capped, and its view reads 2 and 2', async () => {
  const e = await M.env({ label: 'conflict-plus-fix', attach: { max_fix_rounds: 2 } });
  try {
    const { b, bTree } = await conflicting(e);
    for (let i = 0; i < 2; i++) { const f = await e.orch.task.create({ spec: `fix ${i}`, repairs: b.id }); await e.orch.task.cancel({ task_id: f.id, reason: 'spent' }); }
    await e.tick();
    for (const n of [1, 2]) await unresolvedRound(e, b, bTree, n);
    const rv = await reviewOf(e, b.id);
    assert.deepStrictEqual([rv.fix_rounds_used, rv.conflict_rounds_used, rv.rounds_left], [2, 2, rv.rounds_left]);
    assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E2'), [], 'not capped');
    assert.strictEqual((await M.rowOf(e, b.id)).review.max_fix_rounds, 2);
  } finally { await e.close(); }
});

test('the run side counts the same: a conflict fix is not in used(), and conflictTasks counts it', async () => {
  const e = await M.env({ label: 'conflict-counters', attach: { max_fix_rounds: 2 } });
  try {
    const { b, bTree } = await conflicting(e);
    await e.tick();
    await unresolvedRound(e, b, bTree, 1);
    const tasks = (await e.h.task.list({})).tasks;
    const integrations = (await e.h.integration.list({})).integrations;
    const rf = RF.ctxOf({ runId: M.RUN, tasks, steps: [], failures: [], caps: RF.capsOf({ max_fix_rounds: 2 }), integrations });
    assert.strictEqual(RF.used(rf, b.id), 0);
    assert.strictEqual(RF.conflictTasks(rf, b.id), 1);
    assert.strictEqual(RF.capsOf({}).conflict, CF.DEFAULT_MAX_CONFLICT_ROUNDS);
    assert.strictEqual(RF.capsOf({ max_conflict_rounds: 5 }).conflict, 5);
  } finally { await e.close(); }
});

test('a fix_checks fix (same trigger table, an evaluated integration) still counts as a fix round', async () => {
  const e = await M.env({ label: 'conflict-not-checks', attach: { max_fix_rounds: 2 } });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_fix_rounds: 2 });
    const work = async (label, files, acceptance) => {
      const t = await e.orch.task.create({ spec: label, acceptance, policy: M.PLAN });
      const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
      for (const [f, text] of Object.entries(files)) write(wt, f, text);
      commit(wt, `task ${t.id}`);
      assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
      await M.reviewed(e, t, label, 'holds');
      return { t, wt };
    };
    await work('a', { 'bad.txt': 'x\n' }, M.PASS);
    const b = await work('b', { 'check.cjs': "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n" }, { commands: [{ argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }] });
    await e.tick();
    assert.deepStrictEqual(names(await e.tick()), [['fix_checks', b.t.id, 'done']]);
    const rv = await reviewOf(e, b.t.id);
    assert.deepStrictEqual([rv.fix_rounds_used, rv.conflict_rounds_used], [1, 0]);
  } finally { await e.close(); }
});

test('run.attach validates max_conflict_rounds and records it on the run row', async () => {
  const e = await M.env({ label: 'conflict-attach' });
  try {
    await assert.rejects(e.orch.run.attach({ adapter_pid: process.pid, max_conflict_rounds: -1 }), (x) => x.code === 'E_ARGS' && /max_conflict_rounds/.test(x.message));
    await assert.rejects(e.orch.run.attach({ adapter_pid: process.pid, max_conflict_rounds: 1.5 }), (x) => x.code === 'E_ARGS');
    await e.orch.run.attach({ adapter_pid: process.pid, max_conflict_rounds: 4 });
    assert.strictEqual(e.raw('SELECT max_conflict_rounds AS m FROM run ORDER BY seq DESC LIMIT 1')[0].m, 4);
  } finally { await e.close(); }
});
