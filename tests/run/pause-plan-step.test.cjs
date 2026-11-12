'use strict';
require('../helpers/tmp.cjs');
// pause-plan-step.test.cjs — what worker_pause does to a worker the run's plan (the policy executor) is driving. The REAL core, the REAL run
// manager over the fake claude, the REAL executor wiring. The executor is not changed; this file shows what it does today:
//   - a parked builder keeps its task's lease, and nothing renews it (the keep-alive is the worker's own process, and the row is not `running`);
//   - the plan does not take a park for a death: no relaunch, no new build, no exception wake, and the run's idle close is held by the `paused` row;
//   - a plan step that has to hand the paused worker a task reports an exception that names the pause (it is not retried until the orchestrator acts);
//   - the resume brings the worker back on the same session, holding the same lease.
// A lease that runs out under a park: the task stays assigned to the parked builder with no wake, and a resume gives the same lease back unless the task was given to another worker (the last tests).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { makeRepo, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');
const { idleClose } = require('../../src/run/orchestrator-idle-close.cjs');
const { env, stepRows, wired, taken, waitFor, PASS, RUN } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const RED = { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] };
const BY = 'orchestrator:4242';
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const toolsFor = (e, m) => createPauseTools({ manager: async () => m, caller: { role: 'orchestrator', pid: 4242 }, callCore: async (d, a) => { if (d === 'task.get') return e.orch.task.get(a); if (d === 'worker.get') return e.orch.worker.get(a); if (d === 'run.get') return { run: { id: 'r', paused_at: null, ended_at: null } }; throw new Error(`unexpected ${d}`); } });
const leaseOf = async (e, id) => (await e.orch.task.get({ task_id: id })).lease;
// Runs `f` with the clock moved on (the expiry of a lease nobody renews, without waiting its ttl out).
const later = async (f, ms) => { const real = Date.now; Date.now = () => real() + ms; try { return await f(); } finally { Date.now = real; } };

// A plan task built by a coder belay spawned: -> { t, m, x, id (the builder), tools }.
async function building(e) {
  const repo = makeRepo(e.dir);
  const t = await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: PLAN });
  await e.op.task.worktreeCreate({ task_id: t.id, repo });
  const m = e.manager();
  const x = wired(e, m);
  await x.tick();
  const [step] = stepRows(e);
  assert.deepStrictEqual([step.step, step.outcome], ['build', 'done']);
  await m._waitTurn(step.worker_id, 10000);
  return { t, m, x, id: step.worker_id, tools: toolsFor(e, m) };
}

test('a parked builder keeps its task\'s lease; the plan takes no step, no relaunch and raises no exception; the run\'s idle close is held; resume gives it the same lease back', async () => {
  const e = await env('pause-plan');
  try {
    const { t, m, x, id, tools } = await building(e);
    const lease = await leaseOf(e, t.id);
    assert.strictEqual(lease.holder, id);
    const stepsBefore = stepRows(e).length;

    const a = await tools.pause({ worker_id: id });
    assert.deepStrictEqual([a.paused, a.state, a.paused_by], [true, 'paused', BY]);
    assert.deepStrictEqual([a.task.id, a.task.lease.id], [t.id, lease.id], 'the answer names the task the worker holds and its lease');
    assert.match(a.task.note, /not renewed.*does not restart a paused worker/);

    // The lease: still the builder's, not released, and the executor does not touch it.
    const held = await leaseOf(e, t.id);
    assert.deepStrictEqual([held.id, held.holder, held.expired], [lease.id, id, false]);
    assert.strictEqual(e.raw('SELECT released_at FROM lease WHERE id = ? ORDER BY seq DESC LIMIT 1', lease.id)[0].released_at, null);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t.id)[0].n, 1, 'no second lease was written');

    // The plan: a park is not a death. No relaunch (it needs a `dead` row), no new build, no exception.
    await x.tick();
    assert.strictEqual(stepRows(e).length, stepsBefore, `no step was taken: ${JSON.stringify(taken(e).steps)}`);
    const PW = require('../../src/run/policy-wakes.cjs');
    const tasks = (await e.h.task.list({})).tasks;
    const wakes = PW.derive({ runId: RUN, tasks, integrations: [], steps: (await e.h.policy.list({})).rows, failures: [] });
    assert.deepStrictEqual(wakes.filter((w) => w.exception).map((w) => w.exception), [], 'no exception wake for a park');
    assert.strictEqual((await e.orch.worker.get({ worker_id: id })).state, 'paused', 'and the executor did not restart it');

    // The run stays open: the paused row holds the idle close (orchestrator-idle-close.cjs).
    const rows = (await e.orch.worker.list({})).workers;
    const held2 = []; let closed = false;
    const verdict = await idleClose({
      state: { pendingWrites: [], finishing: false }, rows, runId: RUN, pending_deaths: [], turnAtCall: 1, hold: { isPaused: () => false }, awaitingWakeIds: () => [],
      callWatcher: { holds: () => [] }, recordHold: (...args) => { held2.push(args); }, preClose: async () => {}, writeWake: async () => {}, closeThenKillOnDeadline: async () => { closed = true; },
    });
    assert.ok(!closed && !verdict, 'the idle close did not run');
    assert.ok(JSON.stringify(held2).includes(id), 'and it names the parked worker');

    // Resume: the same session, and the task is still its.
    const r = await tools.resume({ worker_id: id });
    assert.deepStrictEqual([r.resumed, r.state, r.session_id], [true, 'running', a.session_id]);
    assert.strictEqual((await leaseOf(e, t.id)).holder, id);
    assert.ok(m._worker(id).child, 'a process again');
  } finally { await e.close(); }
});

test('a lease that runs out under a park: the task still names its holder, the builder is still not dead, and the plan takes no step for it', async () => {
  const e = await env('pause-plan-expiry');
  try {
    const { t, x, id, tools } = await building(e);
    await tools.pause({ worker_id: id });
    const stepsBefore = stepRows(e).length;
    const out = await later(async () => {
      const l = await leaseOf(e, t.id);
      const row = (await e.h.task.list({})).tasks.find((y) => y.id === t.id);
      await x.tick();
      return { l, row, steps: stepRows(e).length, worker: (await e.orch.worker.get({ worker_id: id })).state };
    }, 24 * 3600 * 1000);
    assert.strictEqual(out.l.expired, true, 'nothing renewed it while the worker was parked');
    assert.strictEqual(out.worker, 'paused');
    // Today's behaviour, recorded: see the test's report. An expired lease under a paused builder does not make the plan hand the task on.
    assert.deepStrictEqual([out.row.state, out.row.lease.holder, out.row.lease.expired], ["assigned", id, true], "the task stays assigned to the parked builder with an expired lease: not freed, not handed on");
    assert.strictEqual(out.steps, stepsBefore, `steps after the expiry: ${out.steps} (was ${stepsBefore}); task row ${JSON.stringify({ state: out.row.state, lease: out.row.lease })}`);
  } finally { await e.close(); }
});

test('a plan step that has to hand a paused builder a task (the fix round) waits for the resume, naming the pause; nothing is assigned, and it is taken after the resume', async () => {
  const e = await env('pause-plan-fix');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'write r.txt', acceptance: RED, policy: PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'r.txt', 'r\n'); commit(wt, 'work');
    const w = await e.worker('b1', wt);
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'b1' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: t.id, trigger: 'release' })).state, 'released');
    // b1 is parked (a pause writes this row; the pid is gone).
    await e.orch.worker.write({ id: 'b1', substrate: 'claude-code', state: 'paused', pid: null, session_id: 's-b1', paused_at: Date.now(), paused_by: BY });
    const assigns = [];
    const out = await e.exec({ assignFor: (c) => async (args) => { assigns.push(args); return c.task.assign(args); } }).tick();
    const fixes = out.steps.filter((s) => s.step === 'fix_eval');
    assert.deepStrictEqual(fixes.map((s) => s.outcome), ['skipped'], JSON.stringify(out.steps));
    const row = stepRows(e).find((s) => s.step === 'fix_eval');
    assert.match(row.error, new RegExp(`^E_NOT_NOW: waiting for builder b1, busy with task - \\(paused by ${BY}\\), waiting since \\d+;`), 'the wait says the builder is paused, and by whom');
    assert.deepStrictEqual(assigns, [], 'nothing was assigned to the paused worker');
    // The resume: the same step is taken, by the same builder.
    await e.orch.worker.write({ id: 'b1', substrate: 'claude-code', state: 'idle', pid: process.pid, session_id: 's-b1', paused_at: null, paused_by: null });
    const again = await e.exec({ assignFor: (c) => async (args) => { assigns.push(args); return c.task.assign(args); } }).tick();
    assert.deepStrictEqual(again.steps.filter((s) => s.step === 'fix_eval').map((s) => s.outcome), ['done'], JSON.stringify(again.steps));
    assert.deepStrictEqual(assigns.map((a) => a.worker_id), ['b1'], 'handed to the builder that was paused');
  } finally { await e.close(); }
});

test('resume after the lease ran out under the park gives the worker the same lease back (fresh expiry); the answer and the pause note say so', async () => {
  const e = await env('pause-plan-regrant');
  try {
    const { t, id, tools } = await building(e);
    const lease = await leaseOf(e, t.id);
    const a = await tools.pause({ worker_id: id });
    assert.match(a.task.note, /nothing wakes you when it does.*worker_resume after that gives the worker the same lease back if nobody has been given the task since/);
    const r = await later(async () => {
      assert.strictEqual((await leaseOf(e, t.id)).expired, true);
      return tools.resume({ worker_id: id });
    }, 24 * 3600 * 1000);
    assert.deepStrictEqual([r.resumed, r.lease.regranted, r.lease.lease_id], [true, true, lease.id], JSON.stringify(r.lease));
    assert.match(r.task.note, /the worker holds the task's lease [(]it renews it while it runs[)]/);
    const now = await leaseOf(e, t.id);
    assert.deepStrictEqual([now.id, now.holder, now.expired], [lease.id, id, false], 'the same lease id, no longer expired');
    assert.strictEqual(e.raw('SELECT released_at FROM lease WHERE id = ? ORDER BY seq DESC LIMIT 1', lease.id)[0].released_at, null);
  } finally { await e.close(); }
});

test('resume after the lease ran out and the task was given to another worker: no lease is granted back, and the answer says the hand-back would be refused', async () => {
  const e = await env('pause-plan-reassigned');
  try {
    const { t, id, tools } = await building(e);
    await tools.pause({ worker_id: id });
    const other = await e.worker('b2', (await e.orch.task.get({ task_id: t.id })).worktree.path);
    const r = await later(async () => {
      await e.orch.task.assign({ task_id: t.id, worker_id: 'b2' });
      return tools.resume({ worker_id: id });
    }, 24 * 3600 * 1000);
    assert.strictEqual(r.resumed, true);
    assert.strictEqual(r.lease, undefined, 'no lease granted back');
    assert.match(r.task.note, /lease is held by worker b2, not this worker: a hand-back from it would be refused/);
    assert.strictEqual((await leaseOf(e, t.id)).holder, 'b2', 'the task stays with its new holder');
    assert.ok(other);
  } finally { await e.close(); }
});
