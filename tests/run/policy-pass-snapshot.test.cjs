'use strict';
require('../helpers/tmp.cjs');
// policy-pass-snapshot.test.cjs — the close of a plan-spawned worker (retire): never a worker handed a task since the pass read its rows, one a step due or an unfinished task's plan names,
// or one that holds a live lease or has an assign in flight; the stop path refuses again for a lease. Real core, no model, no sleep.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const { env, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

test('a worker handed a task by hand after the pass read its rows is not retired with the work it was spawned for', async () => {
  const e = await env('snapshot-retire');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const plan = { build: { spawn: { agent_type: 'coder' } }, ...REST };
    const spawnFor = () => async (a) => { await e.worker(a.worker_id, a.worktree); await e.orch.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    const stopped = [];
    let handBy = null; let handed = false; // armed after the first pass
    const view = { ...e.h, integration: { ...e.h.integration, list: async (a) => { if (handBy && !handed) { handed = true; await e.orch.task.assign(handBy); } return e.h.integration.list(a); } } };
    const work = await e.orch.task.create({ spec: 'w', acceptance: PASS, policy: plan });
    const x = e.exec({ spawnFor, stopWorker: async (id) => { stopped.push(id); } }, view);
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['build', 'done']]);
    const builder = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', work.id)[0].holder;
    await e.orch.task.cancel({ task_id: work.id }); // the work no longer needs its builder
    const next = await e.orch.task.create({ spec: 'next by hand', acceptance: PASS });
    handBy = { task_id: next.id, worker_id: builder }; // lands after the second pass has read its task rows
    await x.tick();
    assert.strictEqual(handed, true);
    assert.deepStrictEqual(stopped, [], 'the builder holds a live lease on the task it was handed: it is not stopped');
  } finally { await e.close(); }
});

// A builder belay spawned for work that is cancelled, plus the executor over it. -> { e, x, builder, stopped }
async function retireCase(label, stopWorkerFor) {
  const e = await env(label, { max_parallel_builds: 1 });
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_parallel_builds: 1 });
  const plan = { build: { spawn: { agent_type: 'coder' } }, ...REST };
  const spawnFor = () => async (a) => { await e.worker(a.worker_id, a.worktree); await e.orch.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
  const stopped = [];
  const x = e.exec({ spawnFor, stopWorker: stopWorkerFor(stopped) });
  const work = await e.orch.task.create({ spec: 'w', acceptance: PASS, policy: plan });
  await x.tick();
  const builder = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', work.id)[0].holder;
  await e.orch.task.cancel({ task_id: work.id });
  return { e, x, builder, stopped, plan };
}

test('the same pass hands the retiring builder a build of a task that names it: it is not stopped', async () => {
  const c = await retireCase('snapshot-retire-same-pass', (stopped) => async (id) => { stopped.push(id); });
  try {
    const n = await c.e.orch.task.create({ spec: 'named', acceptance: PASS, policy: { build: { worker: c.builder }, ...REST } });
    const out = await c.x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', n.id, 'done']], 'the step assigns the builder its next task');
    assert.deepStrictEqual(c.stopped, [], 'and the retire in the same pass leaves it alone');
  } finally { await c.e.close(); }
});

test('a stop refused for a live lease is not a retirement: the next pass looks again and stops the worker once it holds nothing', async () => {
  const refuse = { on: true };
  const c = await retireCase('snapshot-retire-refused', (stopped) => async (id) => { if (refuse.on) throw Object.assign(new Error('holds a live lease'), { code: 'E_BUSY' }); stopped.push(id); });
  try {
    await c.x.tick();
    assert.deepStrictEqual(c.stopped, []);
    refuse.on = false;
    await c.x.tick();
    assert.deepStrictEqual(c.stopped, [c.builder], 'retried after the refusal, and stopped');
  } finally { await c.e.close(); }
});

test('the stop belay makes when it retires finished work refuses a worker that holds a live lease; an explicit stop does not come through it', async () => {
  const { liveLease } = require('../../src/mcp/policy-wire.cjs');
  const lease = { holder: 'w1', expired: false };
  const core = (tasks) => ({ task: { list: async () => ({ tasks }) } });
  await assert.rejects(liveLease(core([{ id: 'T', state: 'assigned', lease }]), 'w1'), (err) => err.code === 'E_BUSY' && /holds a live lease on task T.*worker_stop/.test(err.message));
  await liveLease(core([{ id: 'T', state: 'done', lease }, { id: 'U', state: 'assigned', lease: { holder: 'w1', expired: true } }, { id: 'V', state: 'assigned', lease: { holder: 'w2', expired: false } }]), 'w1');
});

test('the retire stop refuses while an assign is in flight on the worker, or when one begins and ends during its lease read', async () => {
  const { retireGuard } = require('../../src/mcp/policy-wire.cjs');
  const none = { task: { list: async () => ({ tasks: [] }) } };
  await retireGuard(none, { assigning: 0, assignSeq: 4 }, 'w1'); // idle: allowed
  await assert.rejects(retireGuard(none, { assigning: 1, assignSeq: 5 }, 'w1'), (err) => err.code === 'E_BUSY' && /being given a task/.test(err.message));
  const w = { assigning: 0, assignSeq: 8 };
  const during = { task: { list: async () => { w.assigning += 1; w.assignSeq += 1; w.assigning -= 1; w.assignSeq += 1; return { tasks: [] }; } } }; // the whole assign happens inside the read: the lease it committed is not in the rows read
  await assert.rejects(retireGuard(during, w, 'w1'), (err) => err.code === 'E_BUSY' && /given a task while its leases were read/.test(err.message));
});

test('a worker an unfinished task\'s plan names is not retired, even when that task cannot be built yet', async () => {
  const c = await retireCase('snapshot-retire-planned-ahead', (stopped) => async (id) => { stopped.push(id); });
  try {
    const gate = await c.e.orch.task.create({ spec: 'not done yet', acceptance: PASS });
    const later = await c.e.orch.task.create({ spec: 'later', depends_on: [gate.id], acceptance: PASS, policy: { build: { worker: c.builder }, ...REST } });
    assert.ok(later.id);
    await c.x.tick();
    assert.deepStrictEqual(c.stopped, [], 'the builder is named for the later task: it stays');
    await c.e.orch.task.cancel({ task_id: later.id });
    await c.x.tick();
    assert.deepStrictEqual(c.stopped, [c.builder], 'once no unfinished task names it, it is retired');
  } finally { await c.e.close(); }
});
