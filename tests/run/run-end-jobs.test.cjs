'use strict';
// run-end-jobs.test.cjs — ADR 0043 decision 2: the run-end note jobs as `belay run` runs them, after the
// orchestrator's adapter has closed, against the store `belay run` owns (memory-jobs.cjs runEndJobs, called from
// src/cli/run-memory-end.cjs). On a real store: the jobs need nothing but the store's rows; they are idempotent
// with a run the adapter already got through; a failure leaves a `run:gave-up` event on the ledger; and with every
// job lever off nothing is loaded or called.

const test = require('node:test');
const assert = require('node:assert');

const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { openCore } = core('index.cjs');
const MJ = require('../../src/run/memory-jobs.cjs');
const { memoryRunEnd } = require('../../src/cli/run-memory-end.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const RUN = 'run-end-1';
const LEVERS = { ...DEFAULTS, notes: true, project: 'acme' };

// A store with one released task held by a worker that is now dead: the run's end has the notes' review to finish.
async function setup() {
  const dir = sandbox();
  const orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify(LEVERS) });
  const t = await orch.task.create({ spec: 'build the parser' });
  await orch.worker.write({ id: 'coder-1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's1', last_event_at: Date.now(), task_id: t.id });
  const a = await orch.task.assign({ task_id: t.id, worker_id: 'coder-1' });
  const w = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'coder-1', run_id: RUN }), embed: false });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', notes: [], result: { summary: 'parser built', verdict: 'holds' } });
  await w.close();
  await orch.worker.write({ id: 'coder-1', substrate: 'claude-code', pid: process.pid, state: 'dead', session_id: 's1', task_id: t.id });
  // `belay run`'s own core: the operator, bound to the run.
  const op = await openCore({ dataDir: dir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  return { dir, orch, op, taskId: t.id };
}
async function teardown(s) {
  await s.op.close();
  await s.orch.shutdownOwner();
  await s.orch.close();
  cleanup(s.dir);
}
const ledger = async (c, kinds) => (await c.memory.events({ run_id: RUN, kinds })).events;

test('legacy: belay run\'s run-end, store only: it finishes from the rows alone, twice over, and writes no summary and no wrap-up', async () => {
  const s = await setup();
  try {
    assert.deepStrictEqual(await MJ.runEndJobs({ core: s.op, runId: RUN, levers: LEVERS }), { outcome: 'done' });
    assert.deepStrictEqual(await MJ.runEndJobs({ core: s.op, runId: RUN, levers: LEVERS }), { outcome: 'done' }, 'a second run-end is a no-op, not a failure');
    assert.deepStrictEqual(await ledger(s.op, ['summary', 'wrapup']), []);
  } finally { await teardown(s); }
});

test('legacy: a run-end that cannot read the run\'s rows leaves run:gave-up on the ledger, naming the code and what did not run', async () => {
  const s = await setup();
  try {
    const broken = { ...s.op, task: { ...s.op.task, list: async () => { throw Object.assign(new Error('store gone'), { code: 'E_OWNER_LOST' }); } } };
    const out = await MJ.runEndJobs({ core: broken, runId: RUN, levers: LEVERS });
    assert.strictEqual(out.outcome, 'error');
    assert.strictEqual(out.error.code, 'E_OWNER_LOST');
    const gave = (await ledger(s.op, ['wrapup'])).filter((e) => e.key === 'run:gave-up');
    assert.strictEqual(gave.length, 1);
    assert.strictEqual(gave[0].ok, 0);
    assert.strictEqual(gave[0].code, 'E_OWNER_LOST');
    assert.match(gave[0].message, /store gone; not done: plan/);
  } finally { await teardown(s); }
});

test('legacy: memoryRunEnd with every job lever off loads nothing and calls nothing', async () => {
  const jobs = { runEndJobs: () => { throw new Error('must not be called'); } };
  const spy = new Proxy({}, { get: (_, k) => { if (k === 'harness') return undefined; throw new Error('the core must not be touched'); } });
  assert.strictEqual(await memoryRunEnd({ core: spy, runId: RUN, levers: { max_fix_rounds: 2 }, jobs }), null, 'no memory block at all');
  assert.strictEqual(await memoryRunEnd({ core: spy, runId: RUN, levers: { memory_levers: { ...DEFAULTS, alpha: 0.7, first_message_index: true } }, jobs }), null, 'levers on that feed no run-end job');
  let got = null;
  const r = await memoryRunEnd({ core: spy, runId: RUN, levers: { memory_levers: { ...DEFAULTS, cost_ledger: true } }, jobs: { runEndJobs: async (a) => { got = a; return { outcome: 'done' }; } } });
  assert.deepStrictEqual(r, { outcome: 'done' });
  assert.strictEqual(got.runId, RUN);
  assert.strictEqual(got.levers.cost_ledger, true);
  // ADR 0044 decision 6: the jobs get the core's harness view, so the rows they write are the harness's
  const view = { channel: 'harness-view' };
  await memoryRunEnd({ core: { harness: () => view }, runId: RUN, levers: { memory_levers: { ...DEFAULTS, cost_ledger: true } }, jobs: { runEndJobs: async (a) => { got = a; return { outcome: 'done' }; } } });
  assert.strictEqual(got.core, view);
});
