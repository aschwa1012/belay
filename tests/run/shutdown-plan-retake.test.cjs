'use strict';
require('../helpers/tmp.cjs');
// shutdown-plan-retake.test.cjs — every place a plan step starts or restarts a worker meets the adapter's refusal of starts (the manager's refuseStarts)
// as a skip, and the next session takes the step again and finishes it once. Session 1 is a REAL run manager that has begun refusing starts, the REAL
// core and the REAL executor; session 2 is a new executor on the same store with the fake restart and spawn the round tests use. For each site: session 1
// is `skipped` (E_NOT_NOW, reopened by the core) with no exception row and no exception wake, and the restart a refused restart would have spent is NOT
// spent (no `restart` claim is written), so session 2 restarts the worker once and the step ends `done`.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { deadPid } = require('../core/helpers.cjs');
const { makeRepo, guarded } = require('../core/worktree-helpers.cjs');
const { validateSpawnArgs } = require('../../src/run/spawn-args.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { env, stepRows, wakesOf, workDone, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const SPAWNING = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, ...REST };
const NAMED = { build: { worker: 'builder-1' }, review: { spawn: { agent_type: 'reviewer' } }, ...REST };
const gone = async () => { throw Object.assign(new Error('gone'), { code: 'E_NOT_FOUND' }); };
const fakeSpawn = (e, spawned) => (stepCore) => async (a) => {
  validateSpawnArgs({ ...a, permission_prompt: false, permit_wait_ms: 1000, effort: null });
  spawned.push(a);
  await e.worker(a.worker_id, a.worktree);
  if (a.task_id) await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id });
  return { id: a.worker_id };
};
const later = async (f, ms = 300000) => { const real = Date.now; Date.now = () => real() + ms; try { return await f(); } finally { Date.now = real; } };
const holder = (e, id) => (e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0] || {}).holder;
const die = (e, id) => e.orch.worker.write({ id, state: 'dead', pid: deadPid(), exit_code: 1, death_established_by: 'exit-event' });
const revive = (e, calls) => async (id) => { calls.push(id); await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now() }); };
const excs = async (e) => (await wakesOf(e)).filter((w) => w.exception);
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const SHUT = /^E_NOT_NOW: the adapter is shutting down/;
const fixesOf = (e, workId) => e.raw('SELECT DISTINCT id FROM task WHERE repairs = ?', workId);

// Session 1's executor: a real manager that refuses starts; `pre` lets the executor ask it before a restart claim is written.
const sessionOne = (e, { pre = true, restartWorker = null } = {}) => {
  const m = e.manager(); m.refuseStarts();
  return e.exec({ restartWorker: restartWorker || ((id) => m.restart({ worker_id: id })), spawnFor: STEPS.spawnFor(m), ...(pre ? { startsRefused: () => m.startsRefused() } : {}), stopWorker: async () => {} });
};

async function refuted(e, plan) {
  const { work, tree, builder } = await workDone(e, plan);
  const review = await e.orch.task.create({ spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
  const w = await e.worker('rv-1', tree);
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: 'rv-1' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'refuted', summary: 'bad', findings: [{ severity: 'blocking', clause: 'a', note: 'bad' }] } });
  await e.h.task.evaluate({ task_id: review.id, worktree: tree, trigger: 'release' });
  return { work, tree, builder, review };
}

for (const [label, plan] of [['a named builder', NAMED], ['a spawn plan', SPAWNING]]) {
  test(`readyWorker: a fix round's dead builder (${label}) is not restarted under the shutdown, spends no restart, and the next session restarts it once`, async () => {
    const e = await env(`retake-ready-${label.length}`);
    try {
      const { work, builder } = await refuted(e, plan);
      await die(e, builder);
      const out1 = await sessionOne(e).tick();
      assert.deepStrictEqual(names(out1), [['fix', 'skipped']]);
      assert.match(stepRows(e).find((s) => s.step === 'fix').error, SHUT);
      assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 0, 'no restart claim was written, so none is spent');
      assert.deepStrictEqual(await excs(e), [], 'no exception wake');
      const calls = []; const spawned = [];
      const out2 = await e.exec({ restartWorker: revive(e, calls), spawnFor: fakeSpawn(e, spawned), stopWorker: async () => {} }).tick();
      assert.deepStrictEqual(names(out2), [['fix', 'done']]);
      assert.deepStrictEqual(calls, [builder], 'the dead builder is restarted once, on its own session');
      assert.deepStrictEqual(spawned, [], 'and no fresh coder replaces it');
      assert.strictEqual(fixesOf(e, work.id).length, 1);
      assert.strictEqual(holder(e, fixesOf(e, work.id)[0].id), builder);
      assert.deepStrictEqual(await excs(e), []);
    } finally { await e.close(); }
  });
}

test('giveTask: a fresh coder refused after the fix task is written leaves it unassigned, and the next session gives it to one coder', async () => {
  const e = await env('retake-give-fix');
  try {
    const { work } = await refuted(e, SPAWNING);
    await die(e, 'builder-1');
    const out1 = await sessionOne(e, { pre: false, restartWorker: gone }).tick(); // the restart is gone, so the step goes on to the spawn
    assert.deepStrictEqual(names(out1), [['fix', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix').error, SHUT);
    assert.strictEqual(fixesOf(e, work.id).length, 1, 'the fix task stands');
    assert.strictEqual(holder(e, fixesOf(e, work.id)[0].id), undefined, 'unassigned');
    assert.deepStrictEqual(await excs(e), []);
    const spawned = [];
    const out2 = await later(() => e.exec({ restartWorker: gone, spawnFor: fakeSpawn(e, spawned), stopWorker: async () => {} }).tick());
    assert.deepStrictEqual(names(out2), [['fix', 'done']]);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(fixesOf(e, work.id).length, 1, 'one fix task across both sessions');
    assert.strictEqual(holder(e, fixesOf(e, work.id)[0].id), spawned[0].worker_id);
    assert.deepStrictEqual(await excs(e), []);
  } finally { await e.close(); }
});

test('giveTask: a fresh reviewer refused after the re-review task is written leaves it unassigned, and the next session gives it to one reviewer', async () => {
  const e = await env('retake-give-rereview');
  try {
    const r = await refuted(e, SPAWNING);
    assert.deepStrictEqual(names(await e.exec().tick()), [['fix', 'done']]);
    const fixId = fixesOf(e, r.work.id)[0].id;
    const l = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', fixId)[0];
    await (await e.worker(r.builder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
    await e.h.task.evaluate({ task_id: fixId, trigger: 'release' });
    await die(e, 'rv-1');
    const out1 = await sessionOne(e, { pre: false, restartWorker: gone }).tick();
    assert.deepStrictEqual(names(out1), [['re_review', 'skipped']]);
    const rr = () => e.raw("SELECT DISTINCT id FROM task WHERE depends_on LIKE ? AND acceptance LIKE '%verdict%'", `%${fixId}%`);
    assert.strictEqual(rr().length, 1, 'the re-review task stands');
    assert.strictEqual(holder(e, rr()[0].id), undefined, 'unassigned');
    assert.deepStrictEqual(await excs(e), []);
    const spawned = [];
    const out2 = await later(() => e.exec({ restartWorker: gone, spawnFor: fakeSpawn(e, spawned), stopWorker: async () => {} }).tick());
    assert.deepStrictEqual(names(out2), [['re_review', 'done']]);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(rr().length, 1, 'one re-review task across both sessions');
    assert.strictEqual(holder(e, rr()[0].id), spawned[0].worker_id);
    assert.deepStrictEqual(await excs(e), []);
  } finally { await e.close(); }
});

test('relaunch (restart): a builder that died holding its task is not relaunched under the shutdown, and the next session relaunches it once', async () => {
  const e = await env('retake-relaunch-restart');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, review: { worker: 'rv' }, ...REST } });
    await e.op.task.worktreeCreate({ task_id: t.id, repo });
    await e.worker('b1', e.dir);
    assert.deepStrictEqual(names(await e.exec().tick()), [['build', 'done']]);
    await die(e, 'b1');
    const out1 = await sessionOne(e).tick();
    assert.deepStrictEqual(names(out1), [['relaunch', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'relaunch').error, SHUT);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 0);
    assert.deepStrictEqual(await excs(e), []);
    const calls = [];
    const out2 = await e.exec({ restartWorker: async (id) => { await revive(e, calls)(id); }, stopWorker: async () => {} }).tick();
    assert.deepStrictEqual(names(out2), [['relaunch', 'done']]);
    assert.deepStrictEqual(calls, ['b1']);
    assert.strictEqual(holder(e, t.id), 'b1');
    assert.deepStrictEqual(await excs(e), []);
  } finally { await e.close(); }
});

test('relaunch (spawn): a coder refused in place of a builder that could not be restarted leaves the task open, and the next session starts one coder', async () => {
  const e = await env('retake-relaunch-spawn');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, ...REST } });
    await e.op.task.worktreeCreate({ task_id: t.id, repo });
    const first = [];
    assert.deepStrictEqual(names(await e.exec({ spawnFor: fakeSpawn(e, first) }).tick()), [['build', 'done']]);
    await die(e, first[0].worker_id);
    const out1 = await sessionOne(e, { pre: false, restartWorker: gone }).tick();
    assert.deepStrictEqual(names(out1), [['relaunch', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'relaunch').error, SHUT);
    assert.deepStrictEqual(await excs(e), []);
    const spawned = [];
    const out2 = await later(() => e.exec({ restartWorker: gone, spawnFor: fakeSpawn(e, spawned), stopWorker: async () => {} }).tick());
    assert.deepStrictEqual(names(out2), [['relaunch', 'done']]);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(holder(e, t.id), spawned[0].worker_id);
    assert.deepStrictEqual(await excs(e), []);
  } finally { await e.close(); }
});

test('restart_silent: a silent builder is not restarted under the shutdown, spends no restart, and the next session restarts it once', async () => {
  const e = await env('retake-silent');
  try {
    const since = Date.now() - 400000;
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await e.worker('b1');
    assert.deepStrictEqual(names(await e.exec().tick()), [['build', 'done']]);
    await e.orch.worker.write({ id: 'b1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-b1', last_event_at: since, silent_since: since, silent_kind: 'tool_result' });
    const out1 = await sessionOne(e).tick();
    assert.deepStrictEqual(names(out1), [['restart_silent', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'restart_silent').error, SHUT);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 0);
    assert.deepStrictEqual(await excs(e), []);
    const calls = [];
    const restarter = async (id) => { calls.push(id); await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.ppid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), silent_since: null, silent_kind: null }); };
    const out2 = await e.exec({ restartWorker: restarter }).tick();
    assert.deepStrictEqual(out2.steps.map((s) => [s.step, s.task_id, s.outcome]), [['restart_silent', t.id, 'done']]);
    assert.deepStrictEqual(calls, ['b1']);
    assert.deepStrictEqual(await excs(e), []);
  } finally { await e.close(); }
});

test('a Codex worker is not assigned a plan task under the shutdown (the message would relaunch it): no lease is written, and the next session assigns it', async () => {
  const e = await env('retake-codex');
  try {
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'cx' } } });
    await e.orch.worker.write({ id: 'cx', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx', last_event_at: Date.now(), worktree: e.dir });
    const m1 = e.manager(); m1.refuseStarts();
    // what the adapter's assignment answers once the lease is written and the relaunch is refused (compose.cjs deliverTask)
    const refusedDelivery = (stepCore) => async (a) => ({ ...(await stepCore.task.assign(a)), delivered: { sent: false, reason: 'the task is assigned but the message was not sent', error: 'E_SHUTDOWN' } });
    const out1 = await e.exec({ assignFor: refusedDelivery, startsRefused: () => m1.startsRefused() }).tick();
    assert.deepStrictEqual(names(out1), [['build', 'skipped']], JSON.stringify(stepRows(e).map((s) => s.error)));
    assert.match(stepRows(e).find((s) => s.step === 'build').error, SHUT);
    assert.strictEqual(holder(e, t.id), undefined, 'no lease was written');
    assert.deepStrictEqual(await excs(e), []);
    const out2 = await e.exec().tick();
    assert.deepStrictEqual(names(out2), [['build', 'done']]);
    assert.strictEqual(holder(e, t.id), 'cx');
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'build').length, 1);
  } finally { await e.close(); }
});

const refusal = () => Object.assign(new Error('spawn was refused: the run manager is shutting down and starts no worker process'), { code: 'E_SHUTDOWN', detail: { refused: 'spawn' } });
const seamThrowing = (e, err) => { let once = true; return { ...e.h, policyAs: (seq) => { const v = e.h.policyAs(seq); return { ...v, task: { ...v.task, get: async (a) => { if (once) { once = false; throw err; } return v.task.get(a); } } }; } }; };

test('the executor\'s net: a start refusal no step caught is a skip, and the next session takes the step; the core\'s own E_SHUTDOWN stays an exception', async () => {
  const e = await env('retake-net');
  try {
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await e.worker('b1');
    const out1 = await e.exec({}, seamThrowing(e, refusal())).tick();
    assert.deepStrictEqual(names(out1), [['build', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /^E_NOT_NOW: E_SHUTDOWN: spawn was refused/);
    assert.deepStrictEqual(await excs(e), []);
    assert.deepStrictEqual(names(await e.exec().tick()), [['build', 'done']]);
    assert.strictEqual(holder(e, t.id), 'b1');
  } finally { await e.close(); }
  const f = await env('retake-net-core');
  try {
    await f.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await f.worker('b1');
    const core = Object.assign(new Error('task.get was refused: this process released the store owner'), { code: 'E_SHUTDOWN' });
    assert.deepStrictEqual(names(await f.exec({}, seamThrowing(f, core)).tick()), [['build', 'exception']], 'the core\'s refusal is not a start refusal');
  } finally { await f.close(); }
});

// The two windows that are ACCEPTED (stated in api.md and the commit). These tests pin what happens there, so a later fix knows to change them.

test('ACCEPTED WINDOW, restart (a named builder, no spawn in the plan): a restart refused after its claim was recorded is a skip, the restart is spent, and the next session waits out the 150 s grace and then halts "already restarted once"', async () => {
  const e = await env('retake-window-restart');
  try {
    const { builder } = await refuted(e, NAMED);
    await die(e, builder);
    const out1 = await sessionOne(e, { pre: false }).tick(); // the flag is set after the check in real life; here the check is absent, so the claim is written and the manager then refuses
    assert.deepStrictEqual(names(out1), [['fix', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix').error, SHUT);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 1, 'the restart claim was written, so the restart is spent');
    assert.deepStrictEqual(await excs(e), [], 'session 1 halts nothing');
    const calls = [];
    const session2 = () => e.exec({ restartWorker: revive(e, calls), stopWorker: async () => {} }).tick();
    const within = await session2();
    assert.deepStrictEqual(names(within), [['fix', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix').error, /restarted a moment ago/, 'inside the grace it waits');
    assert.deepStrictEqual(calls, []);
    const after = await later(session2);
    assert.deepStrictEqual(names(after), [['fix', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix').error, /already restarted once/, 'after the grace it halts');
    assert.deepStrictEqual(calls, [], 'and the dead builder is never restarted');
    assert.strictEqual((await excs(e)).length, 1, 'one exception wake, lifted like any other halt');
  } finally { await e.close(); }
});

test('ACCEPTED WINDOW, Codex: shutdown begins between the assignment\'s lease and the relaunch check, the step is an exception, the worker keeps the lease, and the next session takes nothing', async () => {
  const e = await env('retake-window-codex');
  try {
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'cx' } } });
    await e.orch.worker.write({ id: 'cx', substrate: 'codex', pid: process.pid, state: 'idle', session_id: 's-cx', last_event_at: Date.now(), worktree: e.dir });
    const m1 = e.manager();
    // the assignment as compose.cjs answers it: the lease is written, then shutdown begins, then the Codex relaunch is refused (message.cjs)
    const assignFor = (stepCore) => async (a) => {
      const r = await stepCore.task.assign(a); m1.refuseStarts();
      return { ...r, delivered: { sent: false, reason: 'the task is assigned but the message was not sent: message was refused: the run manager is shutting down and starts no worker process', error: 'E_SHUTDOWN' } };
    };
    const out1 = await e.exec({ assignFor, startsRefused: () => m1.startsRefused() }).tick();
    assert.deepStrictEqual(names(out1), [['build', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /assigned, but the worker was not told/);
    assert.strictEqual(holder(e, t.id), 'cx', 'the worker keeps the lease');
    assert.strictEqual((await excs(e)).length, 1, 'the task is halted until the halt is lifted');
    assert.deepStrictEqual(names(await e.exec().tick()), [], 'the next session takes nothing');
    assert.strictEqual(holder(e, t.id), 'cx');
  } finally { await e.close(); }
});
