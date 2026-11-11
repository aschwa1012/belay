'use strict';
require('../helpers/tmp.cjs');
// policy-merge-busy.test.cjs — a caller's integrate and the plan's integrate step meet while one of them is merging. Never a second merge:
// the caller is refused E_BUSY naming the running integration and who started it; the plan's step is not due while an integration is
// merging, and when it meets the branch lock anyway it ends skipped (E_NOT_NOW), so its claim is reopened, never an exception.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const PS = require('../../src/core/policy-stamp.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
function stall(point, pred) {
  let release; let reached; let taken = false;
  const gate = new Promise((r) => { release = r; });
  const there = new Promise((r) => { reached = r; });
  PS.setHooksForTest({ at: async (p, info) => { if (p === point && !taken && pred(info)) { taken = true; reached(); await gate; } } });
  return { release, reached: there };
}
async function held(e, repo, label) {
  const t = await e.orch.task.create({ spec: `${label} writes ${label}.txt`, acceptance: M.PASS, policy: M.PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${label}.txt`, `${label}\n`); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
  await M.reviewed(e, t, label, 'holds');
  return t;
}
const doneRows = (e) => e.raw("SELECT DISTINCT id FROM integration WHERE state NOT IN ('merging')").map((r) => r.id);
async function race(label, fn) {
  const e = await M.env({ label });
  try { await fn(e); } finally { PS.setHooksForTest(null); await e.close(); }
}

test('the plan\'s step is merging: a caller\'s integrate is refused, names the running integration and the step, and no second merge starts', () => race('busy-step-first', async (e) => {
  const t = await held(e, makeRepo(e.dir), 'a');
  const s = stall('merge.beforeRecord', (i) => i.policy_step !== null);
  const ticking = e.tick();
  await s.reached;
  const running = e.raw("SELECT id FROM integration WHERE state = 'merging'")[0].id;
  await assert.rejects(e.orch.integration.merge({ task_ids: [t.id] }), (err) => {
    assert.strictEqual(err.code, 'E_BUSY');
    assert.match(err.message, new RegExp(`integration ${running} into .* is already running \\(started by the plan's integrate step`));
    assert.deepStrictEqual([err.detail.running_integration, err.detail.started_by], [running, 'policy']);
    return true;
  });
  s.release();
  const out = await ticking;
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['integrate', 'done']]);
  assert.deepStrictEqual(doneRows(e), [running], 'one integration');
}));

test('a caller is merging: the plan\'s step is not due beside it, and takes nothing; the caller\'s merge is the one effect', () => race('busy-caller-first', async (e) => {
  const t = await held(e, makeRepo(e.dir), 'b');
  const s = stall('merge.beforeRecord', (i) => i.policy_step === null);
  const mine = e.orch.integration.merge({ task_ids: [t.id] });
  await s.reached;
  assert.deepStrictEqual((await e.tick()).steps, [], 'a merge is running: the step waits');
  s.release();
  const got = await mine;
  assert.deepStrictEqual(doneRows(e), [got.id], 'one integration');
  assert.deepStrictEqual((await e.tick()).steps, [], 'merged: nothing is due');
}));

test('a step that meets the branch lock (the merge began after its read) ends skipped with a reopened claim, not an exception', async () => {
  const busy = Object.assign(new Error('x'), { code: 'E_BUSY', detail: { key: 'integrate:C:/r:belay/integrate/run' } });
  const core = { task: { get: async () => ({ state: 'done', review: { state: 'holds' }, integration: null }) }, integration: { merge: async () => { throw busy; } } };
  const r = await STEPS.run({ step: 'integrate', task_id: 'w', task_ids: ['w'], trigger: { table: 'task', id: 'r', seq: 1 } }, { core, runId: 'run' });
  assert.strictEqual(r.outcome, 'skipped');
  assert.match(r.error, /^E_NOT_NOW: integration .* is already running; the claim is reopened and the step retaken once it ends/);
});

test('the refusal names only the tasks the running merge was called with, not the ones carried on the branch', () => race('busy-names', async (e) => {
  const repo = makeRepo(e.dir);
  const a = await held(e, repo, 'c1');
  const b = await held(e, repo, 'c2');
  await e.orch.integration.merge({ task_ids: [a.id] });
  const s = stall('merge.beforeRecord', (i) => i.policy_step === null);
  const mine = e.orch.integration.merge({ task_ids: [b.id] });
  await s.reached;
  await assert.rejects(e.orch.integration.merge({ task_ids: [b.id] }), (err) => {
    assert.strictEqual(err.code, 'E_BUSY');
    assert.deepStrictEqual(err.detail.task_ids, [b.id], 'the carried task is not listed');
    assert.ok(!err.message.includes(a.id), err.message);
    return true;
  });
  s.release(); await mine;
}));

test('a merging row whose owner is gone does not hold the plan\'s integrate: the step goes on and the core closes the row abandoned', () => race('busy-stale', async (e) => {
  const repo = makeRepo(e.dir);
  const a = await held(e, repo, 's1');
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[a.id, 'integrate', 'done']]);
  const b = await held(e, repo, 's2');
  const last = e.raw('SELECT * FROM integration ORDER BY seq DESC LIMIT 1')[0];
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '0']).pid; // a pid that has exited
  require('../../src/core/rows.cjs').append(e.orch.owner.engine.store, 'integration', { id: 'stale-1', run_id: last.run_id, repo: last.repo, into_branch: last.into_branch, worktree: last.worktree, created_worktree: 0, base_sha: last.head_sha, head_sha: last.head_sha, task_ids: ['zz'], merged: [], conflict: null, error: null, checks: null, passed: null, junctions: null, removed_at: null, owner_pid: dead, owner_boot: 1, state: 'merging' }, 'test', Date.now());
  assert.strictEqual((await e.h.integration.list({})).integrations.find((i) => i.id === 'stale-1').stale, true);
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[b.id, 'integrate', 'done']], 'a stale row is no merge in flight');
  assert.strictEqual(e.raw("SELECT state FROM integration WHERE id = 'stale-1' ORDER BY seq DESC LIMIT 1")[0].state, 'abandoned', 'and the row is closed');
}));
