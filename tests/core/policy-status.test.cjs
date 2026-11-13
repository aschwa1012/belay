'use strict';
// policy-status.test.cjs — ADR 0071 decision 5: status shows each task's plan back to the user. A run with no plan gains no key, the rows
// come from the run's own tasks, the list is capped with a count, and the text line reads the same tag a task listing shows.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const SP = require('../../src/core/status-plans.cjs');

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

let dir, orch;

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});

after(async () => {
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

test('a run whose tasks have no plan adds no plan key to status', async () => {
  await orch.task.create({ id: 'ps-none', spec: 'x', acceptance: PASS });
  const st = await orch.status.get({ run_id: 'test-run' });
  assert.ok(!('plans' in st) && !('plans_more' in st));
  assert.deepStrictEqual(SP.lines(st), []);
});

test('each task with a plan is shown with its tag and revision, at its current revision', async () => {
  await orch.task.create({ id: 'ps-a', spec: 'x', acceptance: PASS, policy: { review: { worker: 'rev-1' }, fix: 'builder' } });
  await orch.task.create({ id: 'ps-b', spec: 'x', acceptance: PASS, policy: { integrate: 'on_hold' } });
  await orch.task.create({ id: 'ps-b', amend: true, policy: { re_review: 'refuter' } });
  await orch.task.create({ id: 'ps-gone', spec: 'x', acceptance: PASS, policy: { fix: 'builder' } });
  await orch.task.create({ id: 'ps-gone', amend: true, policy: null });
  const st = await orch.status.get({ run_id: 'test-run' });
  assert.deepStrictEqual(st.plans, [
    { task_id: 'ps-a', policy_rev: 1, plan: 'r:rev-1 f:builder' },
    { task_id: 'ps-b', policy_rev: 2, plan: 'rr:refuter' },
  ], 'a handed-back task is not listed; the amended one shows its newest revision');
  assert.deepStrictEqual(SP.lines(st), ['plan ps-a: r:rev-1 f:builder (rev 1)', 'plan ps-b: rr:refuter (rev 2)']);
});

test('the list is capped and names how many were left out', () => {
  const plans = Array.from({ length: SP.MAX_PLANS }, (_, i) => ({ task_id: `t${i}`, policy_rev: 1, plan: 'f:builder' }));
  const out = SP.lines({ plans, plans_more: 4 });
  assert.strictEqual(out.length, SP.MAX_PLANS + 1);
  assert.strictEqual(out[out.length - 1], 'plan: 4 more tasks with a plan');
});

test('only a missing column reads as no plans; a busy or corrupt read is rethrown', () => {
  const failing = (message) => ({ store: { p: () => ({ all: () => { throw new Error(message); } }) } });
  assert.deepStrictEqual(SP.plansOf(failing('no such column: t.policy'), 'r'), {});
  for (const m of ['database is locked', 'database disk image is malformed']) assert.throws(() => SP.plansOf(failing(m), 'r'), new RegExp(m));
});

test('status returns last_done once a run_done receipt was recorded, the newest one, and no key before; recording it claims and waits for nothing', async () => {
  const before = await orch.status.get({ run_id: 'test-run' });
  assert.ok(!('last_done' in before), 'a run not told it is done has no last_done');
  await orch.memory.recordEvent({ kind: 'run_done', key: 'i1@1', message: JSON.stringify({ works: 1, merged: { total: 1 } }) });
  await orch.memory.recordEvent({ kind: 'run_done', key: 'i2@2', message: JSON.stringify({ works: 2, merged: { total: 2 }, not_merged: [{ id: 'x', why: 'conflict' }] }) });
  const st = await orch.status.get({ run_id: 'test-run' });
  assert.strictEqual(st.last_done.key, 'i2@2', 'the newest');
  assert.deepStrictEqual([st.last_done.works, st.last_done.merged.total, st.last_done.not_merged[0].why], [2, 2, 'conflict']);
  assert.strictEqual(typeof st.last_done.at, 'number');
  const again = await orch.status.get({ run_id: 'test-run' });
  assert.deepStrictEqual(again.last_done, st.last_done, 'reading it again returns it again: nothing was claimed');
});

test('a plain status call carries a small last_done at 200 tasks (lists cut, true counts beside them); done_full returns the whole record', async () => {
  const DS = require('../../src/run/done-summary.cjs');
  const id = (n) => `readable-task-name-${String(n).padStart(3, '0')}-`.padEnd(64, 'x');
  const all = Array.from({ length: 300 }, (_, i) => ({ id: id(i), run_id: 'test-run', state: 'done', policy: null, depends_on: [], repairs: null, acceptance: { commands: [] }, integration: null, ...(i >= 200 ? { follows_up: { root: id(0) } } : {}) }));
  const byId = new Map(all.map((t) => [t.id, t]));
  const summary = DS.summaryOf({ runId: 'test-run', all, byId, tasks: all, shouldFix: all.slice(0, 120).map((t, i) => ({ id: t.id, n: 1, review: `${t.id}-review` })), integrates: true, extra: { spawned: 12, cost_usd: 5 } });
  summary.basis = { tasks: 0, integrations: 0 };
  assert.ok(summary.not_merged.length >= 300 && summary.follow_ups.length === 100);
  await orch.memory.recordEvent({ kind: 'run_done', key: 'big@1', message: JSON.stringify(summary) });
  const plain = await orch.status.get({ run_id: 'test-run' });
  const full = await orch.status.get({ run_id: 'test-run', done_full: true });
  const bytes = (o) => Buffer.byteLength(JSON.stringify(o));
  assert.ok(bytes(full.last_done) > 20000, `the whole record is large: ${bytes(full.last_done)}`);
  assert.ok(bytes(plain.last_done) < 8000, `a plain call carries ${bytes(plain.last_done)} bytes of last_done`);
  assert.deepStrictEqual([plain.last_done.not_merged.length, plain.last_done.not_merged_count, plain.last_done.follow_ups.length, plain.last_done.follow_ups_count, plain.last_done.should_fix_open.tasks.length, plain.last_done.should_fix_open.tasks_count], [20, 300, 20, 100, 20, 120]);
  assert.strictEqual(full.last_done.not_merged.length, 300, 'on request, all of it');
  assert.deepStrictEqual([plain.last_done.should_fix_open.reviews.length, full.last_done.should_fix_open.reviews.length, full.last_done.should_fix_open.reviews[7]], [20, 120, `${id(7)}-review`], 'the review that raised each open finding is named at its task\'s index, cut like the list');
  assert.ok(bytes(plain) < bytes(full) - 15000, 'the rest of status is unchanged');
});

test('last_done says whether it is current: true until a task or an integration is written after it, false after, null without a basis', async () => {
  const countOf = async () => new Set((await orch.task.list({})).tasks.map((t) => t.id)).size;
  await orch.task.create({ id: 'ps-cur-a', spec: 'built from', acceptance: PASS });
  await orch.memory.recordEvent({ kind: 'run_done', key: 'cur@1', message: JSON.stringify({ works: 1, basis: { tasks: await countOf(), integrations: 0 } }) });
  const st = await orch.status.get({ run_id: 'test-run' });
  assert.strictEqual(st.last_done.key, 'cur@1');
  assert.strictEqual(st.last_done.current, true);
  assert.strictEqual(st.last_done.ref, require('../../src/core/done-log.cjs').refOf('cur@1'));
  await orch.task.cancel({ task_id: 'ps-cur-a', reason: 'a write to a task the result was built from' });
  assert.strictEqual((await orch.status.get({ run_id: 'test-run' })).last_done.current, true, 'a write to an existing row (a cancel, a worktree removal, a sweep) does not make it the past');
  await orch.task.create({ id: 'ps-after-done', spec: 'more work after done', acceptance: PASS });
  assert.strictEqual((await orch.status.get({ run_id: 'test-run' })).last_done.current, false, 'a task created after the record: it is the past');
  await orch.memory.recordEvent({ kind: 'run_done', key: 'nobasis@2', message: JSON.stringify({ works: 1 }) });
  assert.strictEqual((await orch.status.get({ run_id: 'test-run' })).last_done.current, null);
});
