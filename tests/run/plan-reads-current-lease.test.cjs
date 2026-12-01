'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// plan-reads-current-lease.test.cjs - the window after a host sleep: every lease reads expired while the workers go on, and the keepalive has not
// renewed them yet. The plan's readers (rows of the real core, a clock the test moves) must read a running, live holder's expired lease as held, and
// must still read a dead, stopped or gone holder's as free, with every way of moving the task unchanged.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor, deadPid } = require('../core/helpers.cjs');

const { openCore } = core('index.cjs');
const { teardown } = require('../helpers/teardown.cjs');
const PS = require('../../src/run/policy-steps-run.cjs');
const PE = require('../../src/run/policy-exec.cjs');
const BW = require('../../src/run/builder-wait.cjs');
const { holdsLease } = require('../../src/run/lease-reads.cjs');

let dir, orch, operator;
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const HOUR = 3600000;
const sleepFor = (ms) => { offset += ms; };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  operator = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
});
after(async () => {
  Date.now = realNow;
  await teardown(null, [() => operator && operator.close(), () => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]);
});

const worker = (id, over = {}) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: 1, session_id: `s-${id}`, last_event_at: Date.now(), ...over });
const give = async (id, spec = `work of ${id}`) => {
  await worker(id);
  const t = await orch.task.create({ spec });
  const a = await orch.task.assign({ task_id: t.id, worker_id: id });
  return { task: t, lease: a.new_lease };
};
const rowsOf = async () => ((await orch.task.list({})) || {}).tasks;
const rowOf = async (taskId) => (await rowsOf()).find((t) => t.id === taskId);
const inFlight = async () => PE.buildsInFlight({ runId: 'test-run', tasks: await rowsOf(), steps: [] });

test('the sleep window: an expired lease of a running, live worker is held for the plan (no grant into its turn, a slot spent, no retire)', async () => {
  const { task } = await give('w1');
  assert.strictEqual((await PS.availability({ core: orch }, 'w1', 'reviewer')).busy.task_id, task.id, 'before the sleep: busy');
  sleepFor(HOUR);
  const row = await rowOf(task.id);
  assert.strictEqual(row.lease.expired, true, 'the lease reads expired, and no keepalive tick has run');
  assert.strictEqual(row.lease.held_through_expiry, true);
  const a = await PS.availability({ core: orch }, 'w1', 'reviewer');
  assert.match(a.text, /is busy with task/, 'no review is handed into its running turn');
  assert.ok((await inFlight()).has(task.id), 'its build still spends a slot');
  assert.strictEqual(BW.busyMap(await rowsOf()).get('w1'), task.id, 'a builder queued behind it still waits');
  assert.ok(holdsLease(row));
  // Belay's close of finished work (the retire stop) refuses a worker that holds a lease, read inside the stop's own op.
  await assert.rejects(require('../../src/mcp/policy-wire.cjs').liveLease(orch, 'w1'), (e) => e.code === 'E_BUSY');
});

test('a dead holder, or one whose row is not running, does not hold an expired lease: the task is free for the plan as before', async () => {
  const dead = await give('w-dead');
  const stopped = await give('w-stopped');
  const paused = await give('w-paused');
  await worker('w-dead', { state: 'dead', pid: deadPid(), death_established_by: 'exit-event', keep_leases: true });
  await worker('w-stopped', { state: 'stopped', pid: deadPid(), death_established_by: 'exit-event' });
  await worker('w-paused', { state: 'paused', paused_by: 'operator', paused_at: Date.now() });
  sleepFor(HOUR);
  const rows = await rowsOf();
  for (const t of [dead.task, stopped.task, paused.task]) {
    const r = rows.find((x) => x.id === t.id);
    assert.strictEqual(r.lease.expired, true, t.id);
    assert.strictEqual(r.lease.held_through_expiry, undefined, `${t.id}: the field is absent`);
    assert.strictEqual(holdsLease(r), false, t.id);
    assert.ok(!(await inFlight()).has(t.id), `${t.id}: no slot is spent`);
  }
  assert.strictEqual((await PS.availability({ core: orch }, 'w-dead', 'reviewer')).busy, null);
  assert.strictEqual((await PS.availability({ core: orch }, 'w-stopped', 'reviewer')).busy, null);
  await require('../../src/mcp/policy-wire.cjs').liveLease(orch, 'w-dead'); // resolves: a dead holder's task does not keep it from the close
  await require('../../src/mcp/policy-wire.cjs').liveLease(orch, 'w-stopped');
});

test('the cap is not over-counted: leases of gone workers spend no slot beside a live worker\'s', async () => {
  const live = await give('w-live');
  const gone = await give('w-gone');
  await worker('w-gone', { state: 'dead', pid: deadPid(), death_established_by: 'exit-event', keep_leases: true });
  sleepFor(HOUR);
  const flight = await inFlight();
  assert.ok(flight.has(live.task.id));
  assert.ok(!flight.has(gone.task.id));
});

test('a held-through-expiry lease never makes a task unassignable: assign, take-control and cancel move it as before', async () => {
  const a = await give('w-a'), b = await give('w-b'), c = await give('w-c');
  await worker('w-other');
  sleepFor(HOUR);
  for (const t of [a, b, c]) assert.strictEqual((await rowOf(t.task.id)).lease.held_through_expiry, true);
  const moved = (await orch.task.assign({ task_id: a.task.id, worker_id: 'w-other' })).new_lease;
  assert.strictEqual(moved.supersedes, a.lease.id);
  const after = await rowOf(a.task.id);
  assert.strictEqual(after.lease.holder, 'w-other');
  assert.strictEqual(after.lease.held_through_expiry, undefined, 'the new lease is unexpired and carries no field');
  const took = (await operator.lease.takeControl({ task_id: b.task.id })).new_lease;
  assert.strictEqual((await rowOf(b.task.id)).lease.id, took.id);
  await orch.task.cancel({ task_id: c.task.id, reason: 'not wanted' });
  const gone = await rowOf(c.task.id);
  assert.strictEqual(gone.state, 'cancelled');
  assert.strictEqual(gone.lease, null);
  assert.ok(!(await inFlight()).has(c.task.id));
});

test('an idle holder (running between turns, no hand-back) reads free once its lease expires, at +1 h and at +10 h, as it always did', async () => {
  const { task } = await give('w-idle');
  await worker('w-idle', { mid_turn: 0 }); // its turn ended without a hand-back: the row stays running
  sleepFor(HOUR);
  for (const hours of [1, 10]) {
    if (hours === 10) sleepFor(9 * HOUR);
    const row = await rowOf(task.id);
    assert.strictEqual(row.lease.expired, true, `+${hours} h`);
    assert.strictEqual(row.lease.held_through_expiry, undefined, `+${hours} h: not held`);
    assert.strictEqual((await PS.availability({ core: orch }, 'w-idle', 'reviewer')).busy, null, `+${hours} h: free to a queued review`);
    assert.ok(!(await inFlight()).has(task.id), `+${hours} h: no slot`);
    assert.strictEqual(BW.busyMap(await rowsOf()).has('w-idle'), false, `+${hours} h`);
    await require('../../src/mcp/policy-wire.cjs').liveLease(orch, 'w-idle'); // the retire guard does not hold it
  }
});

test('a hung mid-turn worker stays held, and the silent restart is still due for it', async () => {
  const { task } = await give('w-hung');
  await worker('w-hung', { mid_turn: 1, silent_since: Date.now(), silent_kind: 'tool_result' });
  sleepFor(HOUR);
  const row = await rowOf(task.id);
  assert.strictEqual(row.lease.held_through_expiry, true, 'held, so the plan does not give its turn more work');
  const workers = ((await orch.worker.list({})) || {}).workers;
  const hung = workers.find((x) => x.id === 'w-hung');
  const built = { seq: 1, run_id: row.run_id, step: 'build', task_id: task.id, outcome: 'done', worker_id: 'w-hung', trigger_table: 'task', trigger_id: task.id, trigger_seq: 1 };
  const plan = { ...row, policy: { build: { worker: 'w-hung' } } };
  const steps = PE.due({ runId: row.run_id, tasks: [plan], steps: [built], workers: [hung] }).filter((c) => c.step === 'restart_silent');
  assert.deepStrictEqual(steps.map((c) => [c.task_id, c.worker]), [[task.id, 'w-hung']], 'the plan\'s one restart of a silent worker is due');
  // The orchestrator can still move the task.
  await worker('w-new');
  assert.strictEqual((await orch.task.assign({ task_id: task.id, worker_id: 'w-new' })).new_lease.holder, 'w-new');
});

test('a released lease carries no field and does not hold', async () => {
  const h = await give('w-hb');
  await orch.worker.write({ id: 'w-hb', substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: 1 });
  sleepFor(HOUR);
  const wh = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w-hb' }), embed: false });
  try { await wh.lease.release({ lease_id: h.lease.id, reason: 'done' }); } finally { await wh.close(); }
  const r = await rowOf(h.task.id);
  assert.strictEqual(r.lease, null);
  assert.strictEqual(holdsLease(r), false);
});
