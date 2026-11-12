'use strict';
require('../helpers/tmp.cjs');
// policy-pass-snapshot.test.cjs — a pass reads the task list once and its steps share it (0.5.0, scale). A counting double of the core at 200
// tasks (counting the step's own view of the core too) bounds the reads of one pass and of one step: the pass's own read, plus per named-worker
// step the recheck after the claim (which also judges the halt) and the availability read of the worker the step names. Before this, a step cost
// the same plus two halt checks. The build cap is rechecked after the claim. Real core, no model, no sleep.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const { env, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const TASKS = 200;
const BUILDS = 20; // max_parallel_builds: twenty builds are due in the first pass, the other 180 tasks wait for a slot

// The core with every call to the listed methods counted, by method, on the core and on every view of it a step is given (policyAs).
function counting(h, counts, methods) {
  const groups = (core) => {
    const view = { ...core };
    for (const name of ['task', 'integration', 'policy', 'run', 'worker']) {
      const group = core[name]; if (!group) continue;
      view[name] = { ...group };
      for (const [k, fn] of Object.entries(group)) {
        if (typeof fn === 'function' && methods.includes(`${name}.${k}`)) view[name][k] = async (...a) => { counts[`${name}.${k}`] = (counts[`${name}.${k}`] || 0) + 1; return fn(...a); };
      }
    }
    return view;
  };
  const view = groups(h);
  view.policyAs = (seq) => groups(h.policyAs(seq));
  return view;
}

test('200 tasks, 20 builds in one pass: the task list is read once for the pass, then once per step', async () => {
  const e = await env('snapshot-200', { max_parallel_builds: BUILDS });
  try {
    for (let w = 0; w < BUILDS; w += 1) await e.orch.worker.write({ id: `b${w}`, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-b${w}`, last_event_at: Date.now(), worktree: e.dir });
    for (let i = 0; i < TASKS; i += 1) await e.orch.task.create({ spec: `t${i}`, acceptance: PASS, policy: { build: { worker: `b${i % BUILDS}` }, ...REST } });
    const counts = {};
    const view = counting(e.h, counts, ['task.list', 'integration.list', 'policy.revisions', 'worker.list']);
    const out = await e.exec({}, view).tick();
    const taken = out.steps.filter((s) => s.outcome === 'done').length;
    assert.strictEqual(taken, BUILDS, 'the pass took the builds the cap allows');
    // 1 (the pass) + per step 1 (the recheck after the claim, shared with the halt check and the availability check of the worker the step names)
    const bound = 1 + taken;
    assert.ok(counts['task.list'] <= bound, `task.list ${counts['task.list']} reads for ${taken} steps; bound ${bound}`);
    assert.ok(counts['integration.list'] <= 1 + 2 * taken, `integration.list ${counts['integration.list']} reads; bound ${bound}`);
    assert.ok(counts['policy.revisions'] <= 1 + 2 * taken, `policy.revisions ${counts['policy.revisions']} reads; bound ${bound}`);
    assert.ok(counts['worker.list'] <= 1 + 2 * taken, `worker.list ${counts['worker.list']} reads; bound ${bound}`);
  } finally { await e.close(); }
});

test('a lease handed out by hand between the pass\'s read and a build\'s recheck fills the slot: the build is not taken past max_parallel_builds', async () => {
  const e = await env('snapshot-cap', { max_parallel_builds: 1 });
  try {
    for (const id of ['b1', 'b2']) await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });
    const a = await e.orch.task.create({ spec: 'a', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    const hand = await e.orch.task.create({ spec: 'by hand', acceptance: PASS });
    const claim = e.h.policy.claim; let handed = false;
    const view = { ...e.h, policy: { ...e.h.policy, claim: async (x) => { const r = await claim(x); if (!handed) { handed = true; await e.orch.task.assign({ task_id: hand.id, worker_id: 'b2' }); } return r; } } };
    const out = await e.exec({}, view).tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', a.id, 'skipped']]);
    assert.match(e.raw('SELECT error FROM policy_step WHERE seq = 1')[0].error, /^E_NOT_NOW: no build slot is free after the claim/);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', a.id)[0].n, 0, 'no lease was made for the build');
  } finally { await e.close(); }
});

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

test('a build whose claim failed, and a halted task, hold no slot: the next task builds at max_parallel_builds 1', async () => {
  const e = await env('snapshot-failed-slot', { max_parallel_builds: 1 });
  try {
    for (const id of ['b1', 'b2', 'b3']) await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });
    const failed = await e.orch.task.create({ spec: 'failed build', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    const halted = await e.orch.task.create({ spec: 'halted', acceptance: PASS, policy: { build: { worker: 'b2' }, ...REST } });
    const next = await e.orch.task.create({ spec: 'next', acceptance: PASS, policy: { build: { worker: 'b3' }, ...REST } });
    const rows = (await e.h.task.list({})).tasks;
    const seqOf = (id) => rows.find((t) => t.id === id).seq;
    const ins = e.orch.owner.engine.store.p("INSERT INTO policy_step(run_id, task_id, step, trigger_table, trigger_id, trigger_seq, outcome, error, at, finished_at) VALUES ('test-run', ?, ?, ?, ?, ?, 'exception', 'E_INTERNAL: failed', ?, ?)");
    ins.run(failed.id, 'build', 'task', failed.id, seqOf(failed.id), Date.now(), Date.now()); // its build claim failed
    ins.run(halted.id, 'build', 'task', halted.id, 0, Date.now(), Date.now()); // an exception on another version of the trigger: the task is halted, its current build is unclaimed
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', next.id, 'done']], 'neither the failed build nor the halted task holds the one slot');
  } finally { await e.close(); }
});

test('two passes that each claim a different build at cap 1 both skip at the recheck (conservative); the slot is taken on the next pass, once', async () => {
  const e = await env('snapshot-two-claims', { max_parallel_builds: 1 });
  try {
    for (const id of ['b1', 'b2']) await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });
    const a = await e.orch.task.create({ spec: 'a', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    const b = await e.orch.task.create({ spec: 'b', acceptance: PASS, policy: { build: { worker: 'b2' }, ...REST } });
    // Each pass is shown one task only in its first read, as if the other had been created after it: so each claims a different build, and each recheck sees the other's claim.
    let claimed = 0; let release; const both = new Promise((r) => { release = r; });
    const viewHiding = (hide) => {
      let first = true;
      return { ...e.h,
        task: { ...e.h.task, list: async (x) => { const r = await e.h.task.list(x); if (!first) return r; first = false; return { ...r, tasks: r.tasks.filter((t) => t.id !== hide) }; } },
        policy: { ...e.h.policy, claim: async (x) => { const r = await e.h.policy.claim(x); claimed += 1; if (claimed === 2) release(); await both; return r; } } };
    };
    const [r1, r2] = await Promise.all([e.exec({}, viewHiding(b.id)).tick(), e.exec({}, viewHiding(a.id)).tick()]);
    const first = [...r1.steps, ...r2.steps].map((s) => [s.step, s.outcome]);
    assert.deepStrictEqual(first, [['build', 'skipped'], ['build', 'skipped']], 'each recheck sees the other claim holding the only slot: both are reopened, nothing is built');
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM lease WHERE task_id IN (?, ?)", a.id, b.id)[0].n, 0, 'no lease was made');
    const next = await e.exec().tick();
    assert.deepStrictEqual(next.steps.map((s) => [s.step, s.outcome]), [['build', 'done']], 'the next pass takes the slot, once');
    assert.deepStrictEqual((await e.exec().tick()).steps, [], 'and the other waits for it');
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
