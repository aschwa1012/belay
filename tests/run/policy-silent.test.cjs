'use strict';
require('../helpers/tmp.cjs');
// policy-silent.test.cjs — a silent worker the plan is driving is restarted once by the plan, and the orchestrator is woken (E12) only if that did
// not work or the worker goes silent again (ADR 0074 amendment 17). The executor over the REAL core; the wake side over the rows a poll reads.

const { test } = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');
const PS = require('../../src/run/policy-silent.cjs');
const D = require('../../src/run/run-digest.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, stepRows, wakesOf, PASS, REST, RUN } = require('./policy-review-env.cjs');

const SINCE = Date.now() - 400000;
// The row the run manager writes once it marks a worker silent (silent-worker.cjs): running, its pid alive, a mark.
const goSilent = (e, id, since = SINCE) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: since, silent_since: since, silent_kind: 'tool_result' });
// The run manager's restart reduced to its effect: a new process on the row, running, no mark.
const restarter = (e, calls) => async (id) => {
  calls.push(id);
  await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.ppid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), silent_since: null, silent_kind: null });
};
async function builtBy(e, worker = 'b1') {
  const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker }, ...REST } });
  await e.worker(worker);
  assert.deepStrictEqual((await e.exec().tick()).steps.map((s) => [s.step, s.outcome]), [['build', 'done']]);
  return t;
}

test('a silent builder the plan drives is restarted once, recorded as a step, with no exception; a second silence is the orchestrator\'s', async () => {
  const e = await env('silent-once');
  try {
    const t = await builtBy(e);
    await goSilent(e, 'b1');
    const calls = [];
    const x = e.exec({ restartWorker: restarter(e, calls) });
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['restart_silent', t.id, 'done']]);
    assert.deepStrictEqual(calls, ['b1'], 'the same worker, restarted through the run manager\'s restart');
    const step = stepRows(e).find((s) => s.step === 'restart_silent');
    assert.strictEqual(step.row_ref, 'worker:b1');
    assert.strictEqual(step.worker_id, 'b1');
    assert.strictEqual(step.trigger_id, `b1@${SINCE}`, 'the claim is keyed by the silence it answers');
    assert.deepStrictEqual((await wakesOf(e)).map((w) => w.exception), [], 'belay raised no exception for the silence');
    assert.match(D.lineOf(step), /restart_silent .* done -> worker:b1 by b1/, 'the digest shows the step');
    // Silent again, later: the bound is used, so no step is taken and the wake side sends it.
    await goSilent(e, 'b1', SINCE + 600000);
    assert.deepStrictEqual((await x.tick()).steps, []);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart_silent').length, 1);
  } finally { await e.close(); }
});

test('a restart that did not work ends skipped with its reason: no E8, no halt', async () => {
  const e = await env('silent-refused');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    const failing = e.exec({ restartWorker: async () => { throw Object.assign(new Error('no such worker here'), { code: 'E_NOT_FOUND' }); } });
    assert.deepStrictEqual((await failing.tick()).steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'restart_silent').error, /restart of b1 failed: E_NOT_FOUND/);
    assert.deepStrictEqual((await wakesOf(e)).map((w) => w.exception), [], 'a skipped step is not an exception');
  } finally { await e.close(); }
});

test('a restart refused because the old process may still be running ends skipped with the pid and the kill line in the step row', async () => {
  const e = await env('silent-live');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    const live = e.exec({ restartWorker: async () => { throw Object.assign(new Error('worker b1: restart refused, nothing was launched: pid 4242 may still be running (the kill was sent but pid 4242 is still running), and a second process for this worker would race it. End pid 4242 by hand (belay worker kill b1)'), { code: 'E_PRECONDITION' }); } });
    assert.deepStrictEqual((await live.tick()).steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    const error = stepRows(e).find((s) => s.step === 'restart_silent').error;
    assert.match(error, /pid 4242 may still be running/);
    assert.match(error, /belay worker kill b1/);
  } finally { await e.close(); }
});
test('a restart that returns with the same process on the row is not a success', async () => {
  const e = await env('silent-same-pid');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    const out = await e.exec({ restartWorker: async () => {} }).tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'restart_silent').error, /returned but its row shows state running, pid unchanged, still silent/);
  } finally { await e.close(); }
});

test('a worker the orchestrator assigned itself, one that is not silent and one that is paused or stopping are not restarted', async () => {
  const e = await env('silent-skip');
  try {
    const t = await e.orch.task.create({ spec: 'mine', acceptance: PASS, policy: { build: { worker: 'b1' } } });
    await e.worker('w-own');
    await e.orch.task.assign({ task_id: t.id, worker_id: 'w-own' });
    await goSilent(e, 'w-own');
    const calls = [];
    assert.deepStrictEqual((await e.exec({ restartWorker: restarter(e, calls) }).tick()).steps.filter((s) => s.step === 'restart_silent'), [], 'no step of the plan gave it the task');
    assert.deepStrictEqual(calls, []);
  } finally { await e.close(); }
  const f = await env('silent-states');
  try {
    await builtBy(f);
    const calls = [];
    const x = f.exec({ restartWorker: restarter(f, calls) });
    await f.orch.worker.write({ id: 'b1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-b1', last_event_at: Date.now() });
    assert.deepStrictEqual((await x.tick()).steps, [], 'running and not silent');
    await f.orch.worker.write({ id: 'b1', substrate: 'claude-code', pid: process.pid, state: 'stopping', session_id: 's-b1', last_event_at: SINCE, silent_since: SINCE, silent_kind: 'tool_result' });
    assert.deepStrictEqual((await x.tick()).steps, [], 'a stopping worker is a human\'s or the orchestrator\'s stop');
    assert.deepStrictEqual(calls, []);
  } finally { await f.close(); }
});

// The pure side: which restart is due.
const task = (id, extra = {}) => ({ id, run_id: 'r', state: 'assigned', lease: { holder: 'b1', holder_role: 'worker', expired: false }, seq: 5, depends_on: [], policy: { build: { worker: 'b1' } }, ...extra });
const built = (id, worker = 'b1') => ({ seq: 1, run_id: 'r', step: 'build', task_id: id, outcome: 'done', worker_id: worker, trigger_table: 'task', trigger_id: id, trigger_seq: 1 });
const silentRow = (extra = {}) => ({ id: 'b1', run_id: 'r', state: 'running', pid_alive: true, silent_since: 1000, ...extra });
const restartStep = (seq, outcome, extra = {}) => ({ seq, run_id: 'r', step: 'restart_silent', task_id: 'T', outcome, worker_id: 'b1', trigger_table: 'worker', trigger_id: 'b1@1000', trigger_seq: 0, ...extra });

test('due: a silent running worker the plan gave the task is a restart; the other cases are not', () => {
  const base = { runId: 'r', tasks: [task('T')], steps: [built('T')], workers: [silentRow()] };
  const rows = (snap) => due(snap).filter((c) => c.step === 'restart_silent');
  assert.deepStrictEqual(rows(base).map((c) => [c.task_id, c.worker, c.role, c.trigger]), [['T', 'b1', 'build', { table: 'worker', id: 'b1@1000', seq: 0 }]]);
  assert.deepStrictEqual(rows({ ...base, workers: [silentRow({ silent_since: null })] }), [], 'not silent');
  assert.deepStrictEqual(rows({ ...base, workers: [silentRow({ state: 'paused' })] }), [], 'paused');
  assert.deepStrictEqual(rows({ ...base, workers: [silentRow({ state: 'stopping' })] }), [], 'stopping');
  assert.deepStrictEqual(rows({ ...base, workers: [silentRow({ pid_alive: false })] }), [], 'its pid is gone: the death detector\'s');
  assert.deepStrictEqual(rows({ ...base, workers: undefined }), [], 'no worker rows read');
  assert.deepStrictEqual(rows({ ...base, steps: [] }), [], 'no step of the plan gave it the task');
  assert.deepStrictEqual(rows({ ...base, steps: [built('T', 'b2')] }), [], 'the plan gave it to another worker');
  assert.deepStrictEqual(rows({ ...base, tasks: [task('T', { lease: null, state: 'open' })] }), [], 'it holds nothing');
  assert.deepStrictEqual(rows({ ...base, tasks: [task('T', { state: 'done' })] }), [], 'finished work');
  assert.deepStrictEqual(rows({ ...base, steps: [built('T'), restartStep(2, 'done', { trigger_id: 'b1@500' })] }), [], 'one restart a task: an earlier silence used it');
  assert.deepStrictEqual(rows({ ...base, steps: [built('T'), restartStep(2, 'skipped', { error: 'E_PAUSED: x' })] }).length, 1, 'a reopened claim is not a used restart');
  assert.deepStrictEqual(rows({ ...base, tasks: [task('T', { lease: { holder: 'b1', holder_role: 'worker', expired: true } })] }).length, 1, 'an expired lease is still its holder\'s task');
});

// The wake side, on the rows a poll reads.
const tmpDir = () => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'belay-sl-')).split('\\').join('/');
function wakeSide(initialSteps) {
  const byId = new Map([['T', task('T')]]);
  const w = { steps: initialSteps, clock: 1000, byId, seen: { policyArmed: true }, dataDir: tmpDir() };
  w.call = (events) => PS.holdSilent({ core: { policy: { list: async () => ({ rows: w.steps.slice() }) } }, runId: 'r', events, seen: w.seen, tasks: [...byId.values()], polOf: (t) => PW.policyOf(t, byId), rootOf: (t) => PW.rootOf(t, byId), workers: [silentRow()], dataDir: w.dataDir, now: () => w.clock });
  w.isClaimed = (ev) => D.isClaimed({ dataDir: w.dataDir, runId: 'r', uid: D.wakeUid(ev) });
  return w;
}
const silentEv = (extra = {}) => ({ event: 'silent', worker_id: 'b1', turn: 1, seq: 9, silent_since: 1000, silent_ms: 400000, silent_kind: 'tool_result', ...extra });

test('holdSilent: a silence the plan will restart waits, is dropped and claimed when the restart is done, and is sent when it is not, takes too long or comes again', async () => {
  const w = wakeSide([built('T')]);
  const ev = silentEv();
  assert.deepStrictEqual(await w.call([ev]), [], 'held: the orchestrator is not woken yet');
  assert.deepStrictEqual(await w.call([]), [], 'still waiting for the step');
  w.steps = [built('T'), restartStep(2, 'started')];
  assert.deepStrictEqual(await w.call([]), [], 'in flight');
  w.steps = [built('T'), restartStep(2, 'done', { row_ref: 'worker:b1' })];
  assert.deepStrictEqual(await w.call([]), [], 'done: dropped');
  assert.strictEqual(w.seen.silentHeld.size, 0);
  assert.ok(w.isClaimed(ev), 'and claimed, so a later path does not return it');

  const w2 = wakeSide([built('T')]);
  const ev2 = silentEv();
  assert.deepStrictEqual(await w2.call([ev2]), []);
  w2.steps = [built('T'), restartStep(2, 'skipped', { error: 'restart of b1 failed: x' })];
  assert.deepStrictEqual(await w2.call([]), [{ ...ev2, restart: 'failed' }], 'the restart did not work: the wake goes, and says so');

  const w3 = wakeSide([built('T')]);
  const ev3 = silentEv();
  assert.deepStrictEqual(await w3.call([ev3]), []);
  w3.clock += PS.HOLD_MAX_MS + 1;
  assert.deepStrictEqual(await w3.call([]), [ev3], 'the step never came: sent after the hold bound');

  // The same worker goes silent again in the same task after a done restart: the wake goes at once.
  const w4 = wakeSide([built('T'), restartStep(2, 'done', { trigger_id: 'b1@500', row_ref: 'worker:b1' })]);
  const ev4 = silentEv();
  assert.deepStrictEqual(await w4.call([ev4]), [{ ...ev4, restart: 'again' }]);

  // A worker the plan does not drive is only reported.
  const w5 = wakeSide([]);
  const ev5 = silentEv();
  assert.deepStrictEqual(await w5.call([ev5]), [ev5]);
  // No plan armed: nothing is held.
  const w6 = wakeSide([built('T')]);
  w6.seen.policyArmed = false;
  assert.deepStrictEqual(await w6.call([silentEv()]), [silentEv()]);
});

test('holdSilent: an unreadable step log holds nothing back', async () => {
  const byId = new Map([['T', task('T')]]);
  const ev = silentEv();
  const seen = { policyArmed: true };
  const out = await PS.holdSilent({ core: { policy: { list: async () => { throw new Error('store busy'); } } }, runId: 'r', events: [ev], seen, tasks: [...byId.values()], polOf: (t) => PW.policyOf(t, byId), rootOf: (t) => PW.rootOf(t, byId), workers: [silentRow()] });
  assert.deepStrictEqual(out, [ev]);
});

// Probe PB: under the plan's 30 s budget the manager's restart can return before the worker is up.
test('a restart still coming up reopens the claim, is not a failure, and the wake is dropped once the row is up', async () => {
  const e = await env('silent-in-flight');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    const x = e.exec({ restartWorker: async () => ({ relaunch_in_flight: true, status: 'not ready yet' }) });
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    const step = stepRows(e).find((s) => s.step === 'restart_silent');
    assert.match(step.error, /^E_NOT_NOW: b1 is being restarted and is not up yet/, 'reopened, as the dead-worker relaunch is');
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 1, 'one restart was started, and it is on the record');
    // The wake is held while the row still shows the silence, and is dropped once the relaunch is up and the mark is gone.
    const tasks = (await e.h.task.list({})).tasks; const byId = new Map(tasks.map((r) => [r.id, r]));
    const seen = { policyArmed: true, silentHeld: new Map([['b1:' + SINCE, { ev: { event: 'silent', worker_id: 'b1', silent_since: SINCE }, since: Date.now() }]]) };
    const hold = (workers) => PS.holdSilent({ core: e.h, runId: RUN, events: [], seen, tasks, polOf: (r) => PW.policyOf(r, byId), rootOf: (r) => PW.rootOf(r, byId), workers });
    assert.deepStrictEqual(await hold([{ id: 'b1', state: 'running', pid_alive: true, silent_since: SINCE }]), [], 'still silent: held');
    assert.strictEqual(seen.silentHeld.size, 1);
    await restarter(e, [])('b1');
    assert.deepStrictEqual(await hold([{ id: 'b1', state: 'running', pid_alive: true, silent_since: null }]), [], 'up and not silent: dropped');
    assert.strictEqual(seen.silentHeld.size, 0);
    const retake = await x.tick(); // the claim is taken again once the worker is up, and finished done: the digest does not end on a skip
    assert.deepStrictEqual(retake.steps.map((s) => [s.step, s.outcome, s.row_ref]), [['restart_silent', 'done', 'worker:b1']]);
    assert.deepStrictEqual((await x.tick()).steps, [], 'and nothing starts a second restart');
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 1);
  } finally { await e.close(); }
});

test('a skip that tried nothing (no restart path, a budget refusal, a worker that recovered) is not a failed restart and does not spend the restart', async () => {
  const e = await env('silent-untried');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    const out = await e.exec({}).tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'restart_silent').error, /^this run has no restart path; nothing was restarted/);
  } finally { await e.close(); }
  const skip = (error, extra = {}) => restartStep(2, 'skipped', { error, ...extra });
  const base = { runId: 'r', tasks: [task('T')], workers: [silentRow({ silent_since: 5000 })] };
  for (const error of ['this run has no restart path; nothing was restarted', 'E_BUDGET: the run is at its soft threshold', 'worker b1 is no longer in the silence this step was claimed for; nothing was restarted', 'worker b1 is paused, not running; belay restarts only a running worker']) {
    assert.strictEqual(due({ ...base, steps: [built('T'), skip(error, { trigger_id: 'b1@1000' })] }).filter((c) => c.step === 'restart_silent').length, 1, `a later silence may still be restarted after: ${error}`);
    const w = wakeSide([built('T'), skip(error)]);
    const ev = silentEv();
    assert.deepStrictEqual(await w.call([ev]), [ev], `${error}: the wake goes with no claim about a restart`);
  }
  // A restart that did try and failed does spend it.
  assert.strictEqual(due({ ...base, steps: [built('T'), skip('restart of b1 failed: E_X', { trigger_id: 'b1@1000' })] }).filter((c) => c.step === 'restart_silent').length, 0);
  // The worker recovered on its own while the wake was held: nothing to tell.
  const w = wakeSide([built('T')]);
  assert.deepStrictEqual(await w.call([silentEv()]), [], 'held');
  const recovered = await PS.holdSilent({ core: { policy: { list: async () => ({ rows: [built('T')] }) } }, runId: 'r', events: [], seen: w.seen, tasks: [task('T')], polOf: () => ({ build: { worker: 'b1' } }), rootOf: (t) => t, workers: [silentRow({ silent_since: null })] });
  assert.deepStrictEqual(recovered, []);
  assert.strictEqual(w.seen.silentHeld.size, 0);
});

// Probe PD: every restart returns before the worker is up, and the worker hangs again before the claim is retaken. One restart is a bound all the same.
test('slow restarts do not loop: the task has one restart, the second silence wakes the orchestrator', async () => {
  const e = await env('silent-slow-loop');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    let starts = 0;
    const x = e.exec({ restartWorker: async () => { starts += 1; return { relaunch_in_flight: true, status: 'not ready yet' }; } });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    await goSilent(e, 'b1', SINCE + 600000); // the relaunch hung too: a new silence, before the claim was retaken
    assert.deepStrictEqual((await x.tick()).steps, [], 'no second restart for the task');
    await goSilent(e, 'b1', SINCE + 1200000);
    assert.deepStrictEqual((await x.tick()).steps, [], 'nor a third');
    assert.strictEqual(starts, 1);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 1, 'one restart was started');
    const tasks = (await e.h.task.list({})).tasks; const byId = new Map(tasks.map((r) => [r.id, r]));
    const seen = { policyArmed: true };
    const ev = { event: 'silent', worker_id: 'b1', silent_since: SINCE + 1200000, silent_ms: 400000 };
    const out = await PS.holdSilent({ core: e.h, runId: RUN, events: [ev], seen, tasks, polOf: (r) => PW.policyOf(r, byId), rootOf: (r) => PW.rootOf(r, byId), workers: [{ id: 'b1', state: 'running', pid_alive: true, silent_since: SINCE + 1200000 }] });
    assert.deepStrictEqual(out, [{ ...ev, restart: 'again' }], 'the wake goes, and says belay restarted it once');
    assert.match(require('../../src/run/silent-wake.cjs').textOf(out[0]), /belay restarted it once and it is silent again\.$/);
  } finally { await e.close(); }
});

test('a wake for a silence the row no longer shows is dropped for any worker, planned or not', async () => {
  const ev = silentEv({ worker_id: 'w-own' });
  const seen = { policyArmed: true };
  const out = await PS.holdSilent({ core: { policy: { list: async () => ({ rows: [] }) } }, runId: 'r', events: [ev], seen, tasks: [], polOf: () => null, rootOf: (t) => t, workers: [{ id: 'w-own', state: 'running', pid_alive: true, silent_since: null }] });
  assert.deepStrictEqual(out, []);
  const still = await PS.holdSilent({ core: { policy: { list: async () => ({ rows: [] }) } }, runId: 'r', events: [ev], seen, tasks: [], polOf: () => null, rootOf: (t) => t, workers: [{ id: 'w-own', state: 'running', pid_alive: true, silent_since: ev.silent_since }] });
  assert.deepStrictEqual(still, [ev], 'a worker the plan does not drive, still silent: the wake goes');
});

// The digest line for the step names what it came to, as the other steps' lines do.
test('the digest line of a restart_silent step says the worker was restarted and is running again', async () => {
  const { resultOf } = require('../../src/run/digest-result.cjs');
  assert.strictEqual(await resultOf({}, restartStep(2, 'done', { row_ref: 'worker:b1' })), 'restarted b1, running again');
  assert.strictEqual(await resultOf({}, restartStep(2, 'skipped', { error: 'x' })), null, 'a skip keeps its own outcome');
});

// A restart in flight plus a round aimed at the same worker: the round waits (E_NOT_NOW), it is never an exception (E8).
test('a round aimed at a worker whose silent-restart is in flight waits and does not raise E8', async () => {
  const e = await env('silent-round-wait');
  try {
    await builtBy(e);
    await goSilent(e, 'b1');
    // The manager's restart stops the old life first: the row reads stopping, stopped_by restart, and the call returns before the new one is up.
    const x = e.exec({ restartWorker: async (id) => { await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'stopping', stopped_by: 'restart', session_id: `s-${id}`, last_event_at: Date.now() }); return { relaunch_in_flight: true }; } });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.outcome]), [['restart_silent', 'skipped']]);
    const { readyWorker } = require('../../src/run/policy-rounds-run.cjs');
    const t = (await e.h.task.list({})).tasks[0];
    const r = await readyWorker({ worker: 'b1', task_id: t.id, step: 'fix_checks' }, { core: e.h, dataDir: `${e.dir}/data` }, t.id, 'builder');
    assert.ok(r.res && r.res.outcome === 'skipped' && /^E_NOT_NOW: b1 is being restarted/.test(r.res.error), JSON.stringify(r));
    assert.deepStrictEqual((await wakesOf(e)).map((w) => w.exception), [], 'no E8 for the wait');
    // And while the new life is only starting.
    await e.orch.worker.write({ id: 'b1', substrate: 'claude-code', pid: process.pid, state: 'starting', session_id: 's-b1', last_event_at: Date.now() });
    const s = await readyWorker({ worker: 'b1', task_id: t.id, step: 'fix_checks' }, { core: e.h, dataDir: `${e.dir}/data` }, t.id, 'builder');
    assert.match(s.res.error, /^E_NOT_NOW: b1 is starting/);
  } finally { await e.close(); }
});
