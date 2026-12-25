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
    assert.match(err.message, /read its result with task_list, passing those task ids \(that answer carries the integration id/);
    assert.match(err.message, /These tasks are the plan's to merge, so nothing is needed from you for them; your own tasks not among them still need your integrate after it ends: read its result with task_list/);
    assert.doesNotMatch(err.message, /wake/, 'no wake is promised: which wakes follow depends on the outcome and the plan');
    assert.ok(err.message.includes(t.id), 'the plan\'s tasks are named');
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
    assert.match(err.message, /\(started by an integrate call, tasks /);
    assert.doesNotMatch(err.message, /plan|nothing is needed/, 'a caller\'s merge is not said to be the plan\'s: the caller\'s own wording, as before');
    return true;
  });
  s.release(); await mine;
}));

// The holder said only as far as the row shows it. The row is read with the real rows module's `currentAll`, replaced for the call.
function named(rowsIn, over = {}) {
  const IB = require('../../src/core/integrate-busy.cjs');
  const R = require('../../src/core/rows.cjs');
  const busy = Object.assign(new Error('E_BUSY: the branch lock'), { code: 'E_BUSY', detail: { key: 'integrate:/r:b' } });
  const saved = R.currentAll;
  R.currentAll = (store, table) => (table === 'integration' ? rowsIn : []);
  try { return IB.named({ store: {} }, busy, '/r', 'b', ...(over.args || [])); } finally { R.currentAll = saved; }
}
const mrow = (over) => ({ id: 'i1', state: 'merging', into_branch: 'b', repo: '/r', task_ids: ['A'], merged: [], acted_by: null, trigger: null, owner_pid: process.pid, ...over });

test('the refusal says who holds the lane and tells the caller nothing is needed only when the holder is the plan', () => {
  const planStep = named([mrow({ acted_by: 'policy', trigger: { table: 'task', id: 'R', seq: 1 } })]);
  assert.match(planStep.message, /\(started by the plan's integrate step, tasks A\); nothing was done, and a second merge is never started\. These tasks are the plan's to merge, so nothing is needed from you for them; your own tasks not among them still need your integrate after it ends: read its result with task_list/);
  assert.doesNotMatch(planStep.message, /wait for it to end|wake/, 'no poll is taught and no wake is promised');
  const recheck = named([mrow({ id: 'i2', acted_by: 'policy', trigger: { table: 'integration', id: 'i0', seq: 1 }, task_ids: ['A'] }), mrow({ id: 'i0', state: 'evaluated', merged: [{ task_id: 'A' }] })]);
  assert.match(recheck.message, /\(started by the plan's re-check of a merge whose checks did not finish, tasks A\)/, 'a re-check merges nothing new: its tasks are the ones already merged');
  assert.match(recheck.message, /Nothing is needed from you for it; your own tasks still need your integrate after it ends: read its result with task_list/);
  assert.doesNotMatch(recheck.message, /plan's to merge|wake/);
  assert.deepStrictEqual(recheck.detail.task_ids, ['A'], 'the detail carries the ids the text names');
  for (const holder of [mrow({ acted_by: null }), mrow({ acted_by: null, trigger: { table: 'task', id: 'R', seq: 1 } })]) {
    const caller = named([holder]);
    assert.match(caller.message, /\(started by an integrate call, tasks A\); nothing was done, and a second merge is never started: wait for it to end/);
    assert.doesNotMatch(caller.message, /plan|nothing is needed/);
    assert.strictEqual(caller.detail.started_by, 'caller');
  }
  assert.strictEqual(planStep.detail.started_by, 'policy');
});

test('a merging row whose process is gone is not named as the holder: the refusal stays the plain one, which says nothing false', () => {
  const dead = require('../helpers/dead-pid.cjs').deadPid();
  const out = named([mrow({ acted_by: 'policy', trigger: { table: 'task', id: 'R', seq: 1 }, owner_pid: dead })]);
  assert.strictEqual(out.code, 'E_BUSY');
  assert.doesNotMatch(out.message, /plan|nothing is needed|already running/);
  assert.strictEqual(out.detail.running_integration, undefined);
  const live = named([mrow({ id: 'gone', acted_by: 'policy', owner_pid: dead }), mrow({ id: 'live', acted_by: null })]);
  assert.match(live.message, /integration live /, 'the live holder is named, not the leftover');
});

test('the plan wording fits a refusal at 64-character ids and keeps its remedy', () => {
  const id = 'a'.repeat(64);
  const out = named([mrow({ id: 'i'.repeat(36), task_ids: [id], acted_by: 'policy', trigger: { table: 'task', id: 'R', seq: 1 } })]);
  assert.ok(out.message.includes(id) && /nothing is needed from you for them; .* read its result with task_list, passing those task ids/.test(out.message), out.message);
  assert.ok(Buffer.byteLength(out.message) < 700, `${Buffer.byteLength(out.message)} bytes`); // no byte cap is set on this refusal; the worst case is a 64-character task id and a 36-character integration id
});

test('a merging row whose owner is gone does not hold the plan\'s integrate: the step goes on and the core closes the row abandoned', () => race('busy-stale', async (e) => {
  const repo = makeRepo(e.dir);
  const a = await held(e, repo, 's1');
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[a.id, 'integrate', 'done']]);
  const b = await held(e, repo, 's2');
  const last = e.raw('SELECT * FROM integration ORDER BY seq DESC LIMIT 1')[0];
  const dead = require('../helpers/dead-pid.cjs').deadPid(); // a pid nobody holds
  require('../../src/core/rows.cjs').append(e.orch.owner.engine.store, 'integration', { id: 'stale-1', run_id: last.run_id, repo: last.repo, into_branch: last.into_branch, worktree: last.worktree, created_worktree: 0, base_sha: last.head_sha, head_sha: last.head_sha, task_ids: ['zz'], merged: [], conflict: null, error: null, checks: null, passed: null, junctions: null, removed_at: null, owner_pid: dead, owner_boot: 1, state: 'merging' }, 'test', Date.now());
  assert.strictEqual((await e.h.integration.list({})).integrations.find((i) => i.id === 'stale-1').stale, true);
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[b.id, 'integrate', 'done']], 'a stale row is no merge in flight');
  assert.strictEqual(e.raw("SELECT state FROM integration WHERE id = 'stale-1' ORDER BY seq DESC LIMIT 1")[0].state, 'abandoned', 'and the row is closed');
}));

test('a merging row whose pid now names another, live process does not hold the plan\'s integrate either', () => race('busy-reused-pid', async (e) => {
  const repo = makeRepo(e.dir);
  const a = await held(e, repo, 'r1');
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[a.id, 'integrate', 'done']]);
  const b = await held(e, repo, 'r2');
  const last = e.raw('SELECT * FROM integration ORDER BY seq DESC LIMIT 1')[0];
  // owner_pid is a running process (this one) but the row records another creation time: the pid was reused, so no merge of the row runs
  require('../../src/core/rows.cjs').append(e.orch.owner.engine.store, 'integration', { id: 'reused-1', run_id: last.run_id, repo: last.repo, into_branch: last.into_branch, worktree: last.worktree, created_worktree: 0, base_sha: last.head_sha, head_sha: last.head_sha, task_ids: ['zz'], merged: [], conflict: null, error: null, checks: null, passed: null, junctions: null, removed_at: null, owner_pid: process.pid, owner_boot: 1, state: 'merging' }, 'test', Date.now());
  assert.strictEqual((await e.h.integration.list({})).integrations.find((i) => i.id === 'reused-1').stale, false, 'the list cannot tell: the pid runs');
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[b.id, 'integrate', 'done']]);
  assert.strictEqual(e.raw("SELECT state FROM integration WHERE id = 'reused-1' ORDER BY seq DESC LIMIT 1")[0].state, 'abandoned');
}));

test('markStale marks only a merging row whose pid was created at another time than the row records, and one lookup serves a pid', async () => {
  const { markStale, clearVerdicts } = require('../../src/run/policy-stale.cjs');
  clearVerdicts();
  const calls = [];
  const createdOf = async (pid) => { calls.push(pid); return pid === 7 ? { created: 100 } : pid === 8 ? null : { created: 5 }; };
  const rowsIn = [{ id: 'a', state: 'merging', owner_pid: 7, owner_boot: 100 }, { id: 'b', state: 'merging', owner_pid: 7, owner_boot: 100 }, { id: 'c', state: 'merging', owner_pid: 9, owner_boot: 100 },
    { id: 'd', state: 'merging', owner_pid: 8, owner_boot: 100 }, { id: 'e', state: 'merged', owner_pid: 9, owner_boot: 1 }, { id: 'f', state: 'merging', owner_pid: 9, owner_boot: 100, stale: true }];
  const out = await markStale(rowsIn, { createdOf });
  assert.deepStrictEqual(out.map((r) => [r.id, r.stale === true]), [['a', false], ['b', false], ['c', true], ['d', false], ['e', false], ['f', true]]);
  assert.deepStrictEqual(calls.sort(), [7, 8, 9], 'one lookup per distinct pid');
  assert.strictEqual(await markStale([{ id: 'x', state: 'merged' }], { createdOf: async () => { throw new Error('no lookup without a merging row'); } }).then((r) => r.length), 1);
});

test('a live merge of the store owner this client is attached to takes no process snapshot in any number of passes, and its reused pid is still caught', async () => {
  const { markStale, clearVerdicts } = require('../../src/run/policy-stale.cjs');
  clearVerdicts();
  let snapshots = 0;
  const createdOf = async () => { snapshots += 1; return { created: 1 }; };
  const live = [{ id: 'm', state: 'merging', owner_pid: process.pid, owner_boot: 4242 }];
  const own = { ownerInfo: () => ({ pid: process.pid, created: 4242 }), createdOf };
  for (let n = 0; n < 5; n++) assert.strictEqual((await markStale(live, own))[0].stale, undefined);
  assert.strictEqual(snapshots, 0, 'the owner\'s own row is judged from its creation time');
  // this process holds the lock and knows its creation time once: still none
  const mine = { ownerInfo: () => ({ pid: process.pid }), ownCreated: async () => 4242, createdOf };
  for (let n = 0; n < 5; n++) assert.strictEqual((await markStale(live, mine))[0].stale, undefined);
  assert.strictEqual(snapshots, 0);
  // the same pid with another creation time is a reused pid: caught without a snapshot
  assert.strictEqual((await markStale([{ ...live[0], owner_boot: 7 }], own))[0].stale, true);
  assert.strictEqual(snapshots, 0);
  assert.strictEqual((await markStale(live, { ...mine, ownCreated: async () => null, createdOf: async () => null }))[0].stale, undefined, 'a creation time that cannot be read proves nothing');
});

test('a row of another process is looked up once for a minute, then again', async () => {
  const { markStale, clearVerdicts, VERDICT_MS } = require('../../src/run/policy-stale.cjs');
  clearVerdicts();
  let snapshots = 0, t = 1000;
  const createdOf = async () => { snapshots += 1; return { created: 9 }; };
  const rows = [{ id: 'm', state: 'merging', owner_pid: 123456, owner_boot: 5 }];
  for (let n = 0; n < 4; n++) assert.strictEqual((await markStale(rows, { createdOf, now: () => t }))[0].stale, true);
  assert.strictEqual(snapshots, 1, 'one snapshot serves the passes of a minute');
  t += VERDICT_MS + 1;
  await markStale(rows, { createdOf, now: () => t });
  assert.strictEqual(snapshots, 2);
});

test('a merging row that records no creation time cannot be judged by its pid: past the bound the integrate reaches the core, which refuses it and raises the exception, instead of waiting for ever', async () => {
  const { markStale, UNPROVEN_MS } = require('../../src/run/policy-stale.cjs');
  const row = { id: 'u', state: 'merging', owner_pid: process.ppid, owner_boot: null, written_at: 1000 };
  assert.strictEqual((await markStale([row], { now: () => 1000 + UNPROVEN_MS }))[0].stale, undefined, 'at the bound it still holds the integrate');
  assert.strictEqual((await markStale([row], { now: () => 1001 + UNPROVEN_MS }))[0].stale, true, 'past it, the plan goes on');
  await race('busy-unproven', async (e) => {
    const repo = makeRepo(e.dir);
    const a = await held(e, repo, 'q1');
    assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step, x.outcome]), [[a.id, 'integrate', 'done']]);
    const b = await held(e, repo, 'q2');
    const last = e.raw('SELECT * FROM integration ORDER BY seq DESC LIMIT 1')[0];
    // a live process that is not this one, and a row that names no creation time: belay cannot tell a merge from a reused pid
    require('../../src/core/rows.cjs').append(e.orch.owner.engine.store, 'integration', { id: 'unproven-1', run_id: last.run_id, repo: last.repo, into_branch: last.into_branch, worktree: last.worktree, created_worktree: 0, base_sha: last.head_sha, head_sha: last.head_sha, task_ids: ['zz'], merged: [], conflict: null, error: null, checks: null, passed: null, junctions: null, removed_at: null, owner_pid: process.ppid, owner_boot: null, state: 'merging' }, 'test', Date.now() - UNPROVEN_MS - 60000);
    const out = await e.tick();
    assert.deepStrictEqual(out.steps.map((x) => [x.task_id, x.step, x.outcome]), [[b.id, 'integrate', 'exception']], 'the core refused a pid it cannot prove gone: the exception is the wake');
    assert.match(e.raw('SELECT error FROM policy_step WHERE step = ? ORDER BY seq DESC LIMIT 1', 'integrate')[0].error, /not proven to be the merge/);
  });
});
