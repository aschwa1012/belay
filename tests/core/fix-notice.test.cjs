'use strict';
// fix-notice.test.cjs — ADR 0031 amendment 3: past max_fix_rounds belay still creates the fix and its answer carries a
// fix_notice; a refusal needs the user's own fix_hard_cap, and both levers are carried forward across run epochs.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');

let dir, orch;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
});
after(async () => {
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

const notices = async (work, n) => {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push((await orch.task.create({ spec: `fix ${i + 1}`, repairs: work.id })).fix_notice);
  return out;
};

test('the default (2): no notice for the first two fixes, then one on each later fix, and nothing is refused', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2 });
  const work = await orch.task.create({ spec: 'work' });
  const got = await notices(work, 4);
  assert.deepStrictEqual(got.slice(0, 2), [undefined, undefined]);
  assert.strictEqual(got[2], `task ${work.id} now has 3 fix tasks in this run, past max_fix_rounds 2`);
  assert.strictEqual(got[3], `task ${work.id} now has 4 fix tasks in this run, past max_fix_rounds 2`);
});

test('a run that states neither lever is bounded at 2: the third fix carries the notice, as the derived review reads it', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: null, fix_hard_cap: null, fix_hard_cap_source: null });
  const work = await orch.task.create({ spec: 'wn' });
  const got = await notices(work, 3);
  assert.deepStrictEqual(got.slice(0, 2), [undefined, undefined]);
  assert.match(got[2], /past max_fix_rounds 2/);
});

test('max_fix_rounds 0: the first fix carries the notice', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 0 });
  const work = await orch.task.create({ spec: 'w0' });
  assert.match((await orch.task.create({ spec: 'f', repairs: work.id })).fix_notice, /now has 1 fix task in this run, past max_fix_rounds 0/);
});

test('a hard cap refuses with nothing written; the notice still comes below it', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 1, fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
  const work = await orch.task.create({ spec: 'wh' });
  const got = await notices(work, 3);
  assert.strictEqual(got[0], undefined);
  assert.ok(got[1] && got[2]);
  const before = (await orch.task.list({})).tasks.length;
  await assert.rejects(orch.task.create({ spec: 'f4', repairs: work.id }), (e) => {
    assert.strictEqual(e.code, 'E_FIX_ROUNDS');
    assert.match(e.message, /fix_hard_cap is 3/);
    assert.strictEqual(e.detail.fix_hard_cap, 3);
    return true;
  });
  assert.strictEqual((await orch.task.list({})).tasks.length, before);
});

test('both levers are carried by a reattach that does not name them, and refused if malformed', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 1, fix_hard_cap: 2, fix_hard_cap_source: 'run spec' });
  await orch.run.attach({ adapter_pid: process.pid });
  const work = await orch.task.create({ spec: 'wc' });
  await orch.task.create({ spec: 'a', repairs: work.id });
  assert.ok((await orch.task.create({ spec: 'b', repairs: work.id })).fix_notice);
  await assert.rejects(orch.task.create({ spec: 'c', repairs: work.id }), (e) => e.code === 'E_FIX_ROUNDS');
  await assert.rejects(orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: -1 }), (e) => e.code === 'E_ARGS');
  await orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: null, fix_hard_cap_source: null });
  await orch.task.create({ spec: 'c', repairs: work.id });
});

test('the default hard cap (5, no run timeout, nobody set it) refuses nothing: the sixth fix is made and its answer says so; a declared cap and a null cap are as before', async () => {
  const SRC = 'default, no run timeout';
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: SRC });
  const work = await orch.task.create({ spec: 'wd' });
  const cap = [];
  for (let i = 0; i < 7; i += 1) cap.push((await orch.task.create({ spec: `f${i}`, repairs: work.id })).cap_notice);
  assert.deepStrictEqual(cap.slice(0, 5), [undefined, undefined, undefined, undefined, undefined], 'within the default: no cap notice');
  assert.strictEqual(cap[5], `this is fix 6 for ${work.id}, past belay's default of 5; no cap was set for this run`);
  assert.strictEqual(cap[6], `this is fix 7 for ${work.id}, past belay's default of 5; no cap was set for this run`);
  // work with NO review still shows it: the task view, the lean row, belay notices and the done count read the fix rows
  const list = (await orch.task.list({})).tasks, mine = list.find((t) => t.id === work.id);
  assert.strictEqual(mine.review, null, 'no review names this work');
  assert.deepStrictEqual([mine.fix_default_cap, mine.fix_past_default_cap], [5, 2]);
  const lean = require('../../src/mcp/views.cjs').compactTask(mine);
  assert.deepStrictEqual([lean.fix_default_cap, lean.fix_past_default_cap], [5, 2], 'with no review block the two fields stay on the row');
  const N = require('../../src/cli/cmd-notices.cjs');
  assert.deepStrictEqual(N.fixCapEvents(list.filter((t) => t.run_id === work.run_id), work.run_id).map((e) => [e.task_id, e.fix_rounds_used, e.past]), [[work.id, 7, 2]]);
  const tasks = list.filter((t) => t.run_id === work.run_id && t.state !== 'cancelled');
  assert.strictEqual(require('../../src/run/done-summary.cjs').summaryOf({ runId: work.run_id, all: list, byId: new Map(list.map((t) => [t.id, t])), tasks, integrates: false }).fix_tasks.past_default_cap, 1);
  // a reattach that names neither keeps the default and its source (carried from the unended epoch): still no refusal
  await orch.run.attach({ adapter_pid: process.pid });
  assert.strictEqual((await orch.task.create({ spec: 'f8', repairs: work.id })).cap_notice, `this is fix 8 for ${work.id}, past belay's default of 5; no cap was set for this run`);
  // a cap the user declared (the same number, the run spec as its source) is still a refusal
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
  const wr = await orch.task.create({ spec: 'wrs' });
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await orch.task.create({ spec: `r${i}`, repairs: wr.id })).cap_notice, undefined, 'a declared cap carries no default-cap notice');
  await assert.rejects(orch.task.create({ spec: 'r6', repairs: wr.id }), (e) => e.code === 'E_FIX_ROUNDS' && /fix_hard_cap is 5 \(run spec\)/.test(e.message) && e.detail.fix_hard_cap_source === 'run spec');
  // a run with a timeout and no explicit cap: null cap, notice only, however many fixes
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2, fix_hard_cap: null, fix_hard_cap_source: null });
  const w2 = await orch.task.create({ spec: 'wt' });
  const got = await notices(w2, 7);
  assert.ok(got.slice(2).every(Boolean));
  // an explicit cap from the spec wins and says so
  await orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: 1, fix_hard_cap_source: 'run spec' });
  const w3 = await orch.task.create({ spec: 'wx' });
  await orch.task.create({ spec: 'one', repairs: w3.id });
  await assert.rejects(orch.task.create({ spec: 'two', repairs: w3.id }), (e) => /fix_hard_cap is 1 \(run spec\)/.test(e.message));
  await assert.rejects(orch.run.attach({ adapter_pid: process.pid, fix_hard_cap_source: 7 }), (e) => e.code === 'E_ARGS');
});

test('a fix task that states policy.build carries plan_notice: the plan builds no task that repairs another', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 9, fix_hard_cap: 9, fix_hard_cap_source: 'run spec' });
  const work = await orch.task.create({ spec: 'wp' });
  const fix = await orch.task.create({ spec: 'f', repairs: work.id, policy: { build: { worker: 'b1' } } });
  assert.match(fix.plan_notice, /does not build a task that repairs another.*task_assign.*name re_review and fix in it.*merged with its work/);
  assert.strictEqual((await orch.task.create({ spec: 'f2', repairs: work.id })).plan_notice, undefined, 'a fix with no stated build has none');
  assert.strictEqual((await orch.task.create({ spec: 'w2', policy: { build: { worker: 'b1' } } })).plan_notice, undefined, 'a work task the plan builds has none');
});
