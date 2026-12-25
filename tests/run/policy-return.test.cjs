'use strict';
require('../helpers/tmp.cjs');
// policy-return.test.cjs — a run that is carried on brings back the workers its end took from their tasks. The executor over the real core; the first test
// also over the real run manager and the fake claude executable.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { deadPid } = require('../core/helpers.cjs');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const RL = require('../../src/run/policy-relaunch.cjs');
const RET = require('../../src/run/policy-return.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, stepRows, wakesOf, workDone, waitFor, PASS, REST, RUN } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, ...REST };
const holder = (e, id) => { const l = e.raw('SELECT holder, released_at FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return l && l.released_at == null ? l.holder : null; };
const returns = (e) => stepRows(e).filter((s) => s.step === 'return').map((s) => [s.worker_id, s.outcome]);
const taskOf = async (e, id) => (await e.h.task.list({})).tasks.find((t) => t.id === id);
async function pass(e, extra) { const x = e.exec({ dataDir: `${e.dir}/data`, ...extra }); await x.tick(); await x.settle(); return x; }

// The run ends as `belay run` ends it, and goes on.
const nextLife = async (e) => { await e.op.run.end({ exit_reason: 'the time limit was reached' }); await new Promise((r) => setTimeout(r, 5)); await e.op.run.attach({ adapter_pid: process.pid }); };
const stoppedByEnd = (e, id) => e.orch.worker.write({ id, state: 'stopped', stopped_by: 'run_close', exited_at: Date.now(), exit_code: 0 });
const diedWithRun = (e, id) => e.orch.worker.write({ id, state: 'dead', pid: deadPid(), exited_at: Date.now(), death_established_by: 'run.end: pid not alive when the run ended' });

// A task b1 was given by its plan and had not finished, in a tree of its own.
async function underWay(e, plan = PLAN) {
  const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: PASS, policy: plan });
  const tree = (await e.op.task.worktreeCreate({ task_id: t.id, repo: makeRepo(e.dir) })).worktree.path;
  await e.worker('b1', tree);
  assert.deepStrictEqual((await e.exec().tick()).steps.map((s) => [s.step, s.outcome]), [['build', 'done']]);
  return { t, tree };
}
const up = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, mid_turn: 1, last_event_at: Date.now() });

test('a builder the end of the run stopped is brought back on its session, told to look at its tree, and still holds its task; once in each life', async () => {
  const e = await env('return-real');
  const recv = `${e.dir}/recv.jsonl`; process.env.FAKE_RECV_FILE = recv;
  try {
    const m = e.manager();
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: PASS, policy: PLAN });
    const tree = (await e.op.task.worktreeCreate({ task_id: t.id, repo: makeRepo(e.dir) })).worktree.path;
    const born = await m.spawn({ substrate: 'claude-code', worktree: tree, prompt: 'hello', worker_id: 'b1' });
    await m._waitTurn('b1', 20000);
    assert.deepStrictEqual((await e.exec().tick()).steps.map((s) => [s.step, s.outcome]), [['build', 'done']]);
    const end = async () => { await m.stop({ worker_id: 'b1', mode: 'graceful', by: 'run_close' }); await nextLife(e); };
    await end();
    const restartWorker = (id, { note }) => m.restart({ worker_id: id, first_turn_timeout_ms: 60000, mcp_budget_ms: 30000, note });
    await pass(e, { restartWorker });
    assert.deepStrictEqual(returns(e), [['b1', 'done']]);
    assert.strictEqual(holder(e, t.id), 'b1');
    assert.notStrictEqual(m._worker('b1').pid, born.pid);
    const last = await waitFor(() => fs.readFileSync(recv, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).text).find((x) => /goes on now/.test(x)));
    assert.match(last, /^You were interrupted and resumed\.[^]*look at your tree/);
    await pass(e, { restartWorker });
    assert.strictEqual(returns(e).length, 1, 'one try a life');
    await end();
    await pass(e, { restartWorker });
    assert.deepStrictEqual(returns(e), [['b1', 'done'], ['b1', 'done']], 'the next life has a try of its own');
  } finally { delete process.env.FAKE_RECV_FILE; await e.close(); }
});

test('a reviewer that died with the run in the middle of its review comes back, though its one relaunch is spent; the death wakes nobody', async () => {
  const e = await env('return-reviewer');
  try {
    const { work } = await workDone(e, PLAN, { builder: 'b1' });
    await e.worker('rv');
    await e.exec().tick();
    const review = (await e.h.task.list({})).tasks.find((t) => t.acceptance.verdict === true);
    assert.strictEqual(holder(e, review.id), 'rv');
    const spent = await e.h.policy.claim({ step: 'relaunch', trigger: { table: 'task', id: review.id, seq: 1 }, task_id: review.id, worker_id: 'rv' });
    await e.h.policy.finish({ seq: spent.row.seq, outcome: 'done', row_ref: `task:${review.id}` });
    await stoppedByEnd(e, 'b1'); await diedWithRun(e, 'rv'); await nextLife(e);

    const tasks = (await e.h.task.list({})).tasks, byId = new Map(tasks.map((r) => [r.id, r])), seen = { policyArmed: true };
    const wake = async (events) => RL.holdDeaths({ core: e.h, runId: RUN, seen, tasks: (await e.h.task.list({})).tasks, byId, polOf: (r) => PW.policyOf(r, byId), rootOf: (r) => PW.rootOf(r, byId), workers: (await e.h.worker.list({})).workers, events });
    assert.deepStrictEqual(await wake([{ event: 'death', worker_id: 'rv', turn: 1, seq: 9, life: 'p:1' }]), [], 'held while belay brings it back');
    await pass(e, { restartWorker: (id) => up(e, id) });
    assert.deepStrictEqual(returns(e), [['rv', 'done']], 'the builder has no work left and stays stopped');
    assert.strictEqual(holder(e, review.id), 'rv');
    assert.deepStrictEqual(await wake([]), [], 'and dropped');
    assert.ok(work.id);
  } finally { await e.close(); }
});

test('somebody who begins to work in the tree while the worker comes up keeps it: the worker is stopped again and the orchestrator is woken', async () => {
  const e = await env('return-woken');
  try {
    const { t, tree } = await underWay(e);
    await stoppedByEnd(e, 'b1'); await nextLife(e);
    const stopped = [];
    const restartWorker = async (id) => { await up(e, id); await e.worker('other', tree); await up(e, 'other'); };
    await pass(e, { restartWorker, stopWorker: async (id) => { stopped.push(id); await e.orch.worker.write({ id, state: 'stopped', stopped_by: 'retire' }); } });
    assert.deepStrictEqual([returns(e), stopped], [[['b1', 'exception']], ['b1']]);
    assert.match(stepRows(e).pop().error, /other had begun to work/);
    assert.deepStrictEqual((await wakesOf(e)).map((w) => [w.exception, w.task_id]), [['E8', t.id]]);
  } finally { await e.close(); }
});

test('a worker that cannot come back is replaced by a fresh one of the plan\'s spawn; with none, or with its tree gone, the orchestrator is woken', async () => {
  const e = await env('return-fails');
  try {
    const { t, tree } = await underWay(e);
    const restartWorker = async () => { await diedWithRun(e, 'b1'); throw Object.assign(new Error('no ready event'), { code: 'E_NOT_READY' }); };
    await stoppedByEnd(e, 'b1'); await nextLife(e);
    await pass(e, { restartWorker });
    assert.deepStrictEqual(returns(e), [['b1', 'exception']], 'the plan names its builder: there is no spawn to fall back to');

    await e.orch.task.create({ id: t.id, amend: true, policy: { ...PLAN, build: { spawn: { agent_type: 'coder' } } } });
    await nextLife(e);
    const spawnFor = (stepCore) => async (a) => { await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    await pass(e, { restartWorker, spawnFor });
    assert.deepStrictEqual(returns(e).pop()[1], 'done');
    assert.match(holder(e, t.id), /^bld-/);

    const fresh = holder(e, t.id);
    await stoppedByEnd(e, fresh); await nextLife(e);
    fs.renameSync(tree, `${tree}-moved`);
    const tried = [];
    await pass(e, { restartWorker: async (id) => { tried.push(id); } });
    assert.deepStrictEqual([returns(e).pop(), tried], [[fresh, 'exception'], []]);
    fs.renameSync(`${tree}-moved`, tree);
  } finally { await e.close(); }
});

// The four things that can happen between the restart and the step's look at what came of it. Each: [b1's plan, what the restart does] -> the step's end and what it did.
const SPAWN = { ...PLAN, build: { spawn: { agent_type: 'coder' } } };
async function whileComingUp(label, plan, restart) {
  const e = await env(label);
  try {
    const { t, tree } = await underWay(e);
    if (plan !== PLAN) await e.orch.task.create({ id: t.id, amend: true, policy: plan });
    await stoppedByEnd(e, 'b1'); await nextLife(e);
    const did = [];
    const later = [];
    await pass(e, {
      restartWorker: (id) => restart({ e, t, tree, id, later }),
      assignFor: (sc) => async (a) => { did.push(`assign ${a.worker_id}`); return sc.task.assign(a); },
      stopWorker: async (id) => { did.push(`stop ${id}`); },
      spawnFor: () => async () => { did.push('spawn'); throw new Error('not here'); },
    });
    await Promise.all(later);
    return { end: returns(e), did, state: (await taskOf(e, t.id)).state, wakes: (await wakesOf(e)).map((w) => w.exception) };
  } finally { await e.close(); }
}

test('a worker that hands back within the restart\'s own wait is not given its task again, by a return or a relaunch', async () => {
  const handBack = async (e, t) => { const l = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', t.id)[0]; await (await e.worker('b1')).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h' } }); };
  const r = await whileComingUp('return-quick', PLAN, async ({ e, t, id }) => { await up(e, id); await handBack(e, t); });
  assert.deepStrictEqual(r, { end: [['b1', 'done']], did: [], state: 'released', wakes: [] });

  const e = await env('relaunch-quick');
  try {
    const { t } = await underWay(e);
    await e.orch.worker.write({ id: 'b1', state: 'dead', pid: deadPid(), exit_code: 1, death_established_by: 'exit-event' });
    await pass(e, { restartWorker: async (id) => { await up(e, id); await e.orch.task.assign({ task_id: t.id, worker_id: id }); await handBack(e, t); } });
    assert.deepStrictEqual([stepRows(e).find((s) => s.step === 'relaunch').outcome, (await taskOf(e, t.id)).state], ['done', 'released']);
  } finally { await e.close(); }
});

test('no fresh worker is started beside somebody who began to work in the tree while the restart failed', async () => {
  const r = await whileComingUp('return-beside', SPAWN, async ({ e, tree }) => {
    await e.worker('other', tree); await up(e, 'other'); await diedWithRun(e, 'b1');
    throw Object.assign(new Error('no ready event'), { code: 'E_NO_READY' });
  });
  assert.deepStrictEqual([r.end, r.did, r.wakes], [[['b1', 'exception']], [], ['E8']]);
});

test('a worker the user kills or pauses while it comes back is left to the user: not replaced, and no failure', async () => {
  const killed = await whileComingUp('return-killed', SPAWN, async ({ e, id }) => {
    const pid = deadPid(); await up(e, id); require('../../src/core/kill-mark.cjs').mark(`${e.dir}/data`, id, pid);
    await e.orch.worker.write({ id, state: 'dead', pid, exited_at: Date.now(), death_established_by: 'exit-event' });
  });
  assert.deepStrictEqual([killed.end, killed.did, killed.wakes], [[['b1', 'skipped']], [], []]);
  const paused = await whileComingUp('return-paused', SPAWN, async ({ e, id }) => { await up(e, id); await e.orch.worker.write({ id, state: 'paused', paused_at: Date.now(), paused_by: 'operator:1' }); });
  assert.deepStrictEqual([paused.end, paused.did, paused.wakes], [[['b1', 'done']], [], []]);
});

test('a restart that answers before its launch has ended is waited for, though the row still says stopped', async () => {
  const r = await whileComingUp('return-slow', SPAWN, async ({ e, id, later }) => { later.push(new Promise((f) => setTimeout(f, 1200)).then(() => up(e, id))); return { relaunch_in_flight: true }; });
  assert.deepStrictEqual([r.end, r.did, r.wakes], [[['b1', 'done']], [], []]);
});

test('the wakes\' own reading of the rows sees both things the end of the run cut off: the worker to bring back, and the hand-back nobody checked', async () => {
  const e = await env('return-watcher');
  try {
    const { t } = await underWay(e);
    const cut = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { ...PLAN, build: { worker: 'b2' } } });
    const w = await e.worker('b2', (await e.op.task.worktreeCreate({ task_id: cut.id, repo: makeRepo(e.dir) })).worktree.path);
    const a = await e.orch.task.assign({ task_id: cut.id, worker_id: 'b2' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await stoppedByEnd(e, 'b1'); await stoppedByEnd(e, 'b2'); await nextLife(e);
    const watcher = PW.createPolicyWatcher({ core: e.h, runId: RUN, enabled: true });
    await watcher.poll({});
    const { firstDue } = require('../../src/run/policy-carried.cjs').carriage(watcher.snapshot());
    assert.deepStrictEqual(firstDue.map((c) => [c.step, c.task_id]), [['return', t.id], ['rerun_eval', cut.id]]);
  } finally { await e.close(); }
});

test('who comes back: only a worker the run\'s end took, with a session, from an unfinished task its plan gave it', () => {
  const task = (over = {}) => ({ id: 'T', run_id: 'r', state: 'assigned', seq: 5, depends_on: [], policy: { build: { worker: 'b1' } }, lease: { holder: 'b1', holder_role: 'worker' }, ...over });
  const worker = (over = {}) => ({ id: 'b1', state: 'stopped', stopped_by: 'run_close', session_id: 's', exited_at: 50, task_id: 'T', ...over });
  const step = { seq: 1, run_id: 'r', step: 'build', task_id: 'T', outcome: 'done', worker_id: 'b1' };
  const due = ({ t, w, steps = [step], life = { epoch: 3, since: 100 }, isKilled } = {}) => RET.list({ runId: 'r', tasks: [task(t)], workers: [worker(w)], steps, life, isKilled }).map((c) => c.trigger.id);
  assert.deepStrictEqual(due(), ['b1@3']);
  assert.deepStrictEqual(due({ t: { state: 'open', lease: null }, w: { state: 'dead', stopped_by: null } }), ['b1@3'], 'its death released the task');
  const never = {
    'the first life': { life: null }, 'stopped by the user': { w: { stopped_by: 'operator' } }, 'stopped by the orchestrator': { w: { stopped_by: 'orchestrator' } }, paused: { w: { state: 'paused', stopped_by: null } },
    'never ready': { w: { session_id: null } }, killed: { w: { state: 'dead' }, isKilled: () => true }, 'died in this life': { w: { state: 'dead', exited_at: 150 } },
    'handed back': { t: { state: 'released', lease: null } }, done: { t: { state: 'done', lease: null } }, 'held by another': { t: { lease: { holder: 'w9', holder_role: 'worker' } } },
    'not given by the plan': { steps: [] }, 'no plan': { t: { policy: null } },
  };
  for (const [why, o] of Object.entries(never)) assert.deepStrictEqual(due(o), [], why);
});
