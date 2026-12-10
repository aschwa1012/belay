'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// lease-read-callers.test.cjs - the readers of a lease that has run out, each on its own: the orchestrator's task view, the start line task.create
// answers (build slot and builder wait), the retire stop guard and the idle stop. An expired lease of a running, mid-turn worker whose pid answers
// reads as held in all four; the same lease of a dead, stopped, paused, starting or between-turns worker reads free. Real core rows and a clock the
// test moves (no timers), so the fields come from the core's own read and the readers only decide.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor, deadPid } = require('../core/helpers.cjs');

const { openCore } = core('index.cjs');
const { teardown } = require('../helpers/teardown.cjs');
const V = require('../../src/mcp/views.cjs');
const { createRetire } = require('../../src/run/policy-retire.cjs');
const { stopIfIdleDone } = require('../../src/run/idle-stop.cjs');

let dir, orch;
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const HOUR = 3600000;
const ACC = { files_within_owned: true };
const PLAIN = { build: { spawn: { agent_type: 'coder' } } };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, max_parallel_builds: 1 });
});
after(async () => {
  Date.now = realNow;
  await teardown(null, [() => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]);
});

// One row per way a worker can be, each with whether its expired lease must read as held.
const dead = () => ({ state: 'dead', pid: deadPid(), death_established_by: 'exit-event', keep_leases: true });
const VARIANTS = [
  ['running mid-turn, pid alive', {}, true],
  ['dead', dead(), false],
  ['stopped', { state: 'stopped', pid: deadPid(), death_established_by: 'exit-event' }, false],
  ['paused', { state: 'paused', paused_by: 'operator', paused_at: 0 }, false],
  ['starting', { state: 'starting' }, false],
  ['running between turns', { mid_turn: 0 }, false],
  ['between turns, its background command running', { mid_turn: 0, bg_running: 1 }, true],
];

let n = 0;
const worker = (id, over = {}) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: 1, session_id: `s-${id}`, last_event_at: Date.now(), ...over });
const clear = async () => { for (const t of ((await orch.task.list({})) || {}).tasks) if (t.state === 'open' || t.state === 'assigned') await orch.task.cancel({ task_id: t.id, reason: 'next case' }); };

// A work task leased to a worker in the given state, its lease run out by the clock; returns the task row as task.list reads it.
async function expired(over) {
  const id = `w-${++n}`;
  await worker(id);
  const t = await orch.task.create({ spec: `work ${n}` });
  await orch.task.assign({ task_id: t.id, worker_id: id });
  await worker(id, over);
  offset += HOUR;
  const row = (((await orch.task.list({})) || {}).tasks).find((x) => x.id === t.id);
  assert.strictEqual(row.lease.expired, true, 'the lease reads expired');
  return { id, row };
}

test('the orchestrator\'s task view carries held_through_expiry for a held lease only', async () => {
  for (const [name, over, held] of VARIANTS) {
    await clear();
    const { row } = await expired(over);
    assert.strictEqual(row.lease.held_through_expiry === true, held, `${name}: core row`);
    const lease = V.compactTask(row).lease;
    assert.strictEqual(lease.expired, true, `${name}: still says expired`);
    assert.strictEqual(lease.held_through_expiry, held ? true : undefined, `${name}: the view`);
  }
});

test('the start line of a new build: an expired lease of a running worker still spends the slot and keeps its builder busy; a gone one does neither', async () => {
  for (const [name, over, held] of VARIANTS) {
    await clear();
    const { id, row } = await expired(over);
    const slot = await orch.task.create({ id: `b-${n}`, spec: 'b', acceptance: ACC, files_owned: ['cap'], policy: PLAIN });
    await orch.task.cancel({ task_id: slot.id });
    const wait = await orch.task.create({ id: `c-${n}`, spec: 'c', acceptance: ACC, files_owned: ['cap'], policy: { build: { worker: id } } });
    if (held) {
      assert.strictEqual(slot.start, 'after a build slot frees (1 build at a time; 1 of 1 in use or ahead of it)', `${name}: slot spent`);
      assert.strictEqual(wait.start, `after builder ${id} is free (busy with task ${row.id}; no build slot is spent while it waits)`, `${name}: builder busy`);
    } else {
      assert.strictEqual(slot.start, 'now', `${name}: no slot spent`);
      assert.strictEqual(wait.start, 'now', `${name}: builder free`);
    }
  }
});

test('the retire stop guard leaves a worker whose expired lease is held, and closes one whose lease is gone', async () => {
  for (const [name, over, held] of VARIANTS) {
    await clear();
    const { id, row } = await expired(over);
    const finished = { id: 'X', run_id: row.run_id, state: 'cancelled', handoff: null, lease: null }; // the work the worker was spawned for: finished
    const tasks = [finished, row];
    const stopped = [];
    const retire = createRetire({
      spawnedFor: new Map([[id, 'X']]), retired: new Set(), read: async (fn, field, fb) => { const r = await fn({}); return (r && r[field]) || fb; },
      g: { task: { list: async () => ({ tasks }) }, worker: { list: async () => ({ workers: [] }) } }, // no paused row: only the lease guard decides
      stopWorker: async (wid) => { stopped.push(wid); }, log: () => {}, errText: (e) => String(e && e.message), runId: row.run_id, now: () => Date.now(), recordOf: null,
    });
    await retire(tasks);
    assert.deepStrictEqual(stopped, held ? [] : [id], `${name}: ${held ? 'kept' : 'retired'}`);
  }
});

test('the idle stop refuses a worker whose other lease is expired but held, and stops one whose lease is gone', async () => {
  for (const [name, over, held] of VARIANTS) {
    await clear();
    const { id } = await expired(over);
    const w = { id, turnEnded: true, settled: false, stopRequested: false, parkRequested: null, queue: Promise.resolve(), op: null, evaluation: null, launches: 1 };
    const stops = [];
    const manager = { _worker: (wid) => (wid === id ? w : null), stop: async ({ worker_id, guard }) => { if (guard && await guard()) return null; stops.push(worker_id); return { worker_id, graceful: true }; } };
    const done = { id: 'finished', state: 'done', handoff: { by: id } };
    const r = await stopIfIdleDone(manager, { stopIdleOnDone: true, core: orch }, done);
    assert.strictEqual(r.stopped, !held, `${name}: stopped`);
    if (held) assert.match(r.reason, /holds the lease on task/, `${name}: why`);
    assert.deepStrictEqual(stops, held ? [] : [id], `${name}: stop calls`);
  }
});
