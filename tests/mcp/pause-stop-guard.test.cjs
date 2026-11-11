'use strict';
require('../helpers/tmp.cjs');
// pause-stop-guard.test.cjs — the orchestrator may not lift a pause that is not its own by stop-then-restart, through the wiring itself:
//   - the built adapter (belay-mcp.cjs: worker_stop, worker_restart) with the operator's pause made by the real CLI over the adapter pipe,
//     and again while that pause is still parking (the row reads `stopping`);
//   - the plan's stopWorker in policy-wire.cjs, captured from the executor's own options;
//   - the guards refuse, and say nothing was done, when the row cannot be read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const { launch, sandboxDir, ROOT } = require('./rpc.cjs');
const { refuseStopOfOthersPause } = require('../../src/run/pause-owner.cjs');
const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');

const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;

const cli = (args, data) => new Promise((resolve) => {
  const p = spawn(process.execPath, [`${ROOT}/src/cli/belay.cjs`, ...args, '--data', data, '--json'], { windowsHide: true, env: { ...process.env } });
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.once('exit', (status) => { let j = null; try { j = JSON.parse(status === 0 ? out : err); } catch { /* left null */ } resolve({ status, j }); });
});
async function start(t, env = {}) {
  const data = sandboxDir('stopguard');
  fs.mkdirSync(`${data}/wt`, { recursive: true });
  const a = launch({ role: 'orchestrator', data, fake: false, noEmbed: true, env: { BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS }), ...env } });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  const s = await a.call('worker_spawn', { substrate: 'claude-code', worktree: `${data}/wt`, prompt: 'go', worker_id: 'w1' });
  assert.strictEqual(s.isError, false, JSON.stringify(s.structuredContent));
  return { a, data };
}
const row = async (a) => (await a.call('status', {})).structuredContent.workers.find((w) => w.id === 'w1') || {};
const until = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); } };

test('adapter: after the operator\'s CLI pause, worker_stop is refused and worker_restart cannot bring the worker back', { timeout: 120000 }, async (t) => {
  const { a, data } = await start(t);
  await a.call('worker_wait', { worker_ids: ['w1'], timeout_ms: 20000 });
  const p = await cli(['pause', 'w1'], data);
  assert.deepStrictEqual([p.status, p.j.paused], [0, true]);
  const stop = await a.call('worker_stop', { worker_id: 'w1', mode: 'graceful' });
  assert.deepStrictEqual([stop.isError, stop.structuredContent.error], [true, 'E_PAUSED']);
  assert.match(stop.structuredContent.message, /paused by operator:\d+, not by the orchestrator/);
  const restart = await a.call('worker_restart', { worker_id: 'w1' });
  assert.deepStrictEqual([restart.isError, restart.structuredContent.error], [true, 'E_PAUSED']);
  assert.match(restart.structuredContent.message, /the operator resumes it first \(belay resume w1\)/);
  assert.strictEqual((await row(a)).state, 'paused');
});

test('adapter: while the operator\'s pause is still parking (row `stopping`), worker_stop is refused too', { timeout: 120000 }, async (t) => {
  const { a, data } = await start(t, { FAKE_ANSWER_DELAY_MS: '30000', FAKE_IGNORE_INTERRUPT: '1', FAKE_IGNORE_STDIN_END: '1', BELAY_TEST_MODE: '1' });
  await until(async () => (await row(a)).state === 'running');
  const pausing = cli(['pause', 'w1'], data);
  await until(async () => (await row(a)).state === 'stopping');
  const stop = await a.call('worker_stop', { worker_id: 'w1', mode: 'graceful' });
  assert.deepStrictEqual([stop.isError, stop.structuredContent.error], [true, 'E_PAUSED'], JSON.stringify(stop.structuredContent));
  assert.match(stop.structuredContent.message, /paused by operator:\d+/);
  const p = await pausing;
  assert.strictEqual(p.j && p.j.paused, true, 'the operator\'s own pause completed');
  assert.strictEqual((await row(a)).state, 'paused');
});

test('the guard looks at the manager record\'s park in flight, not only at the row', async () => {
  const rows = { state: 'stopping', paused_by: null };
  const w = { parkRequested: { by: 'operator:9' } };
  await assert.rejects(refuseStopOfOthersPause(async () => rows, 'w1', 'worker_stop', w), (e) => e.code === 'E_PAUSED' && /operator:9/.test(e.message));
  await refuseStopOfOthersPause(async () => rows, 'w1', 'worker_stop', { parkRequested: { by: 'orchestrator:1' } }); // its own park: not refused
  await assert.rejects(refuseStopOfOthersPause(async () => rows, 'w1', 'worker_stop', { pauseOnLaunch: { by: 'operator:3 [budget (run $5.00)]' } }), (e) => e.code === 'E_PAUSED');
});

test('both guards fail closed: an unreadable row refuses and says nothing was done', async () => {
  await assert.rejects(refuseStopOfOthersPause(async () => { throw new Error('store down'); }, 'w1'), (e) => e.code === 'E_PRECONDITION' && /could not read worker w1's row.*nothing was done/.test(e.message));
  await refuseStopOfOthersPause(async () => null, 'nope'); // no such worker: the manager's own refusal follows
  const mk = (callCore, worker) => createPauseTools({ manager: async () => ({ _worker: () => worker || null, resume: async () => { throw new Error('must not be reached'); } }), caller: { role: 'orchestrator', pid: 1 }, callCore });
  const runDown = mk(async (n) => { if (n === 'run.get') throw new Error('x'); return {}; });
  await assert.rejects(runDown.resume({ worker_id: 'w1' }), (e) => e.code === 'E_PRECONDITION' && /could not read the run row.*nothing was done/.test(e.message));
  const workerDown = mk(async (n) => { if (n === 'run.get') return { run: { id: 'r', paused_at: null } }; throw new Error('x'); });
  await assert.rejects(workerDown.resume({ worker_id: 'w1' }), (e) => e.code === 'E_PRECONDITION' && /could not read worker w1's row.*nothing was done/.test(e.message));
  await assert.rejects(mk(async () => { throw new Error('x'); }).guardStop('w1'), (e) => e.code === 'E_PRECONDITION');
});

test('the plan\'s stopWorker (policy-wire.cjs) is guarded the same way', async () => {
  const Exec = require('../../src/run/policy-exec.cjs');
  const real = Exec.createPolicyExecutor; let opts = null;
  Exec.createPolicyExecutor = (o) => { opts = o; return { arm() {}, isArmed: () => false, close: async () => {}, tick: async () => {} }; };
  delete require.cache[require.resolve('../../src/mcp/policy-wire.cjs')];
  try {
    const wire = require('../../src/mcp/policy-wire.cjs');
    const stopped = [];
    const manager = { stop: async (a) => { stopped.push(a.worker_id); return { ok: true }; }, restart: async () => ({}), _worker: () => null, _closing: () => false, shutdown: async () => {}, setPolicyWait() {} };
    const h = { policyAs: () => ({}), task: { list: async () => ({ tasks: [] }) }, worker: { get: async ({ worker_id }) => ({ id: worker_id, state: 'paused', paused_by: worker_id === 'op' ? 'operator:5' : 'orchestrator:5' }) } };
    const ex = wire.start({ core: { harness: () => h }, manager, opts: { runId: 'r', dataDir: sandboxDir('pw') }, run: null });
    assert.ok(ex && opts, 'the executor was created with the wiring');
    await assert.rejects(opts.stopWorker('op'), (e) => e.code === 'E_PAUSED' && /a plan step: worker op is paused by operator:5/.test(e.message));
    assert.deepStrictEqual(stopped, [], 'nothing was stopped');
    await opts.stopWorker('mine');
    assert.deepStrictEqual(stopped, ['mine'], 'the orchestrator\'s own pause may be stopped');
    await manager.shutdown();
  } finally { Exec.createPolicyExecutor = real; delete require.cache[require.resolve('../../src/mcp/policy-wire.cjs')]; }
});

test('the note on an already-paused worker with a task does not advise worker_stop or a resume for a pause that is not the orchestrator\'s', async () => {
  const say = async (by) => {
    const manager = async () => ({ _worker: () => ({ taskId: 't1', substrate: 'claude-code' }), pause: async () => ({ already: true, paused_by: by, paused_at: 1, row: { state: 'paused' } }) });
    const callCore = async () => ({ lease: { id: 'l', holder: 'w1', expires_at: 5 } });
    return (await createPauseTools({ manager, caller: { role: 'orchestrator', pid: 1 }, callCore }).pause({ worker_id: 'w1' })).task.note;
  };
  const theirs = await say('operator:1');
  assert.match(theirs, /not the orchestrator's pause: only the operator resumes or stops this worker \(belay resume w1\)/);
  assert.doesNotMatch(theirs, /worker_stop|worker_resume/);
  assert.match(await say('orchestrator:1'), /task_assign gives the task to another worker \(worker_stop releases no lease\)/);
});
