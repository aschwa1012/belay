'use strict';
require('../helpers/tmp.cjs');
// worker_message with interrupt: true. Mechanism under test: the stream-json interrupt, then the stdin write (no pause, no relaunch). The
// answer carries its proof: the interrupt's own response, the cut turn's result, and the pid and session before and after. Every case drives
// the fake executables. FAKE_ANSWER_GATE_FILE holds a turn open until the test writes the file; FAKE_INTERRUPT_RACE makes the turn end on
// its own as the interrupt arrives (`before`: its result is already on the wire ahead of the response; `after`: right behind it) or makes
// the interrupt acknowledged but never land (`ack-only`). The bounds are shortened with BELAY_INTERRUPT_MS (test mode), never slept through.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup(t, runId, env = {}, opts = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-msgint-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const gate = fwd(path.join(d, 'gate'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1', ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS }, ...opts });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { core, m, worktree: fwd(path.join(d, 'wt')), received, release: () => fs.writeFileSync(gate, 'go') };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
const refusal = (p) => p.then((x) => ({ unexpected: x }), (e) => ({ code: e.code, detail: e.detail, message: e.message }));
const spawn1 = (m, worktree, extra = {}) => m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', ...extra });
const count = (received, text) => received().filter((r) => r.text === text).length;
const seen = (received, text) => until(() => received().find((r) => r.text === text)); // the fake writes its record when it reads stdin, later than the manager's write returns

test('mid-turn interrupt: the turn is cut, the text is the next thing read, and the answer proves it (same process, same session)', async (t) => {
  const { m, core, worktree, received, release } = setup(t, 'run-int-cut', { gated: true });
  await spawn1(m, worktree, { task_id: 't1' });
  const w = m._worker('w1');
  const pid = w.pid; const session = w.sessionId;
  assert.equal(w.turnEnded, false);
  const lease = [...core.leases.values()].find((l) => l.holder === 'w1');
  const a = await m.message({ worker_id: 'w1', text: 'change of plan', interrupt: true });
  assert.equal(a.channel, 'stdin');
  assert.equal(a.interrupt.applied, true);
  assert.equal(a.interrupt.mechanism, 'stream-json interrupt, then stdin write (no pause)');
  assert.equal(a.interrupt.response, 'success', "the interrupt's own control_response");
  assert.equal(a.interrupt.turn_result, 'error_during_execution', "the cut turn's own result");
  assert.equal(a.interrupt.turn, 1, 'the turn that was cut');
  assert.equal(a.pid, pid); assert.equal(a.session_id, session); assert.equal(w.pid, pid);
  assert.equal(a.turn, 2, 'the text started turn 2 (turn 1 counted as ended)');
  assert.match(a.note, /turn 1 was cut by the interrupt; this message was written next/);
  assert.equal(a.mid_turn, false);
  assert.equal((await seen(received, 'change of plan')).in_turn, false, 'the worker read it after the cut, with no turn running');
  assert.equal(w.turns, 1, 'the cut turn was recorded as a turn');
  assert.equal(core.currentWorker('w1').state, 'running');
  assert.equal(core.currentWorker('w1').mid_turn, 1, 'mid-turn again on the new text');
  // Plan step: the process, the session and the task lease are untouched.
  assert.equal(a.task.task_id, 't1', 'a worker holding a task: the answer names the plan step');
  assert.match(a.task.plan_step, /lease kept.*no death seen.*hand-back is still owed/);
  assert.equal(lease.released_at, null); assert.equal(lease.holder, 'w1');
  assert.equal(m._worker('w1').launches, 1, 'no relaunch');
  release();
  await until(() => w.turns >= 2);
  assert.equal(count(received, 'change of plan'), 1);
});

test('a worker with no task gets no task field in an interrupt answer', async (t) => {
  const { m, worktree, release } = setup(t, 'run-int-notask', { gated: true });
  await spawn1(m, worktree);
  const a = await m.message({ worker_id: 'w1', text: 'go', interrupt: true });
  assert.equal(a.interrupt.applied, true);
  assert.equal(a.task, undefined);
  release();
});

test('interrupt between turns is a plain message and says no turn was cut', async (t) => {
  const { m, worktree, received } = setup(t, 'run-int-idle');
  await spawn1(m, worktree);
  await m._waitTurn('w1', 20000);
  const a = await m.message({ worker_id: 'w1', text: 'next', interrupt: true });
  assert.equal(a.channel, 'stdin');
  assert.equal(a.interrupt.applied, false);
  assert.match(a.interrupt.reason, /between turns/);
  assert.equal(a.mid_turn, false);
  assert.equal(a.turn, 2);
  await seen(received, 'next');
  assert.equal(count(received, 'next'), 1);
  assert.equal(m._worker('w1').interrupting, null);
});

for (const mode of ['before', 'after']) {
  test(`race: the turn ends on its own as the interrupt arrives (result ${mode} the response): no cut is claimed, the message is delivered once`, async (t) => {
    const { m, worktree, received, release } = setup(t, `run-int-race-${mode}`, { gated: true, FAKE_INTERRUPT_RACE: mode });
    await spawn1(m, worktree);
    const w = m._worker('w1');
    const pid = w.pid;
    const a = await m.message({ worker_id: 'w1', text: 'racing', interrupt: true });
    assert.equal(a.interrupt.applied, false, 'nothing was cut: the turn finished first');
    assert.equal(a.interrupt.response, 'success');
    assert.equal(a.interrupt.turn_result, 'success', 'the turn ended with a success result, not a cut');
    assert.match(a.interrupt.reason, /finished on its own/);
    assert.equal(a.pid, pid);
    assert.equal(a.turn, 2);
    assert.equal((await seen(received, 'racing')).in_turn, false);
    assert.equal(w.turns, 1);
    release();
    await until(() => w.turns >= 2);
    assert.equal(count(received, 'racing'), 1, 'delivered exactly once');
  });
}

test('race: the interrupt is never acknowledged and the turn ends on its own meanwhile: applied is false and the message is delivered once', async (t) => {
  const { m, worktree, received, release } = setup(t, 'run-int-race-noack', { gated: true, FAKE_IGNORE_INTERRUPT: '1', BELAY_INTERRUPT_MS: '1000' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const p = m.message({ worker_id: 'w1', text: 'unacked', interrupt: true });
  await until(() => w.controlWaiters.size === 1); // the interrupt is on the wire
  release(); // the turn ends on its own
  const a = await p;
  assert.equal(a.interrupt.applied, false);
  assert.equal(a.interrupt.response, null);
  assert.equal(a.interrupt.turn_result, 'success');
  await seen(received, 'unacked');
  await until(() => w.turns >= 2);
  assert.equal(count(received, 'unacked'), 1);
});

test('race: the interrupt is not acknowledged and the turn does not end: the message is NOT sent, the error says so, and a retry is not blocked', async (t) => {
  const { m, worktree, received, release } = setup(t, 'run-int-noack', { gated: true, FAKE_IGNORE_INTERRUPT: '1', BELAY_INTERRUPT_MS: '300' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const e = await refusal(m.message({ worker_id: 'w1', text: 'lost?', interrupt: true }));
  assert.equal(e.code, 'E_SUBSTRATE');
  assert.equal(e.detail.message_sent, false);
  assert.equal(e.detail.interrupt.response, null);
  assert.match(e.message, /did not acknowledge the interrupt.*NOT sent.*unknown whether turn 1 was cut/);
  assert.equal(count(received, 'lost?'), 0, 'nothing reached the worker');
  assert.equal(w.interrupting, null, 'the in-flight mark is cleared');
  assert.equal(w.turnWaiters.length, 0, 'no waiter is left behind');
  release();
  await until(() => w.turnEnded);
});

test('race: acknowledged, but the turn does not end within the bound: E_BUSY, the message is not sent', async (t) => {
  const { m, worktree, received } = setup(t, 'run-int-ackonly', { gated: true, FAKE_INTERRUPT_RACE: 'ack-only', BELAY_INTERRUPT_MS: '300' });
  await spawn1(m, worktree);
  const e = await refusal(m.message({ worker_id: 'w1', text: 'not cut', interrupt: true }));
  assert.equal(e.code, 'E_BUSY');
  assert.equal(e.detail.message_sent, false);
  assert.equal(e.detail.interrupt.response, 'success');
  assert.match(e.message, /acknowledged the interrupt but turn 1 had not ended.*NOT sent/);
  assert.equal(count(received, 'not cut'), 0);
});

test('race: a stop lands between the interrupt and the write: the message is not sent and the error says the interrupt was', async (t) => {
  const { m, worktree, received } = setup(t, 'run-int-stop', { gated: true, FAKE_INTERRUPT_RACE: 'ack-only' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const p = refusal(m.message({ worker_id: 'w1', text: 'too late', interrupt: true }));
  await until(() => w.interrupting && w.controlWaiters.size === 0 && w.turnWaiters.length === 1); // acknowledged, waiting for the cut turn's end
  await m.stop({ worker_id: 'w1', mode: 'kill', timeout_ms: 5000 });
  const e = await p;
  assert.equal(e.code, 'E_SUBSTRATE');
  assert.equal(e.detail.message_sent, false);
  assert.match(e.message, /exited during the interrupt; the message was not sent/);
  assert.equal(count(received, 'too late'), 0);
});

test('race: a pause that begins while the cut turn is ending refuses the write with E_PAUSED-or-exit, and nothing is sent', async (t) => {
  const { m, worktree, received } = setup(t, 'run-int-pause', { gated: true, FAKE_INTERRUPT_RACE: 'ack-only' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const p = refusal(m.message({ worker_id: 'w1', text: 'no', interrupt: true }));
  await until(() => w.interrupting && w.controlWaiters.size === 0 && w.turnWaiters.length === 1);
  await m.pause({ worker_id: 'w1', by: 'operator:9' });
  const e = await p;
  assert.ok(e.code === 'E_SUBSTRATE' || e.code === 'E_PAUSED', JSON.stringify(e));
  assert.equal(e.detail.message_sent, false);
  assert.equal(count(received, 'no'), 0);
});

test('a second interrupt while one is in flight is refused E_BUSY (op interrupt); a plain message waits behind it and is then written (it does not fail, it does not overtake)', async (t) => {
  const { m, worktree, received } = setup(t, 'run-int-flight', { gated: true, FAKE_INTERRUPT_RACE: 'ack-only', BELAY_INTERRUPT_MS: '1500' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const first = refusal(m.message({ worker_id: 'w1', text: 'first', interrupt: true }));
  await until(() => w.interrupting);
  const plain = m.message({ worker_id: 'w1', text: 'plain' }); // queued inside belay behind the interrupt
  const e = await refusal(m.message({ worker_id: 'w1', text: 'second', interrupt: true }));
  assert.equal(e.code, 'E_BUSY'); assert.equal(e.detail.op, 'interrupt');
  assert.equal(count(received, 'plain'), 0, 'the plain message has not been written while the interrupt is in flight');
  assert.equal((await first).code, 'E_BUSY', 'the first interrupt acknowledged but the turn did not end: refused, its text not sent');
  const p = await plain;
  assert.equal(p.channel, 'stdin'); assert.equal(p.mid_turn, true);
  await seen(received, 'plain');
  assert.deepEqual(received().map((r) => r.text).filter((x) => !x.startsWith('hello')), ['plain'], 'neither interrupt text was written; the plain one once');
});

test('interrupt on a worker that is still starting is refused (a plain message is not)', async (t) => {
  const { m, core, worktree } = setup(t, 'run-int-starting');
  let out = null; let seen = 0;
  const write = core.worker.write;
  core.worker.write = async (r) => {
    const res = await write(r);
    if (r.id === 'w1' && r.state === 'starting' && ++seen === 2 && !out) out = refusal(m.message({ worker_id: 'w1', text: 'early', interrupt: true }));
    return res;
  };
  await spawn1(m, worktree);
  const e = await out;
  assert.equal(e.code, 'E_BUSY');
  assert.equal(e.detail.state, 'starting');
});

test('interrupt while the worker compacts is queued without interrupting, and says so', async (t) => {
  const { m, worktree } = setup(t, 'run-int-compact', { FAKE_CTX_START: '500', FAKE_CTX_STEP: '0', FAKE_COMPACT_DELAY_MS: '60000' }, { compactAtTokens: 1 });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  await until(() => w.cp && w.cp.inflight);
  const a = await m.message({ worker_id: 'w1', text: 'during compact', interrupt: true });
  assert.equal(a.channel, 'queued');
  assert.equal(a.interrupt.applied, false);
  assert.match(a.interrupt.reason, /compacting.*would cut the compaction/);
  assert.equal(w.controlWaiters.size, 0);
});

test('interrupt on paused, stopping, stopped and dead workers keeps the plain refusals', async (t) => {
  const s1 = setup(t, 'run-int-paused');
  await spawn1(s1.m, s1.worktree);
  await s1.m._waitTurn('w1', 20000);
  await s1.m.pause({ worker_id: 'w1', by: 'operator:1' });
  assert.equal((await refusal(s1.m.message({ worker_id: 'w1', text: 'x', interrupt: true }))).code, 'E_PAUSED');

  const s2 = setup(t, 'run-int-stopping');
  await spawn1(s2.m, s2.worktree);
  await s2.m._waitTurn('w1', 20000);
  let got = null;
  const write = s2.core.worker.write;
  s2.core.worker.write = async (r) => { const out = await write(r); if (r.id === 'w1' && r.state === 'stopping' && !got) got = refusal(s2.m.message({ worker_id: 'w1', text: 'late', interrupt: true })); return out; };
  await s2.m.stop({ worker_id: 'w1', mode: 'graceful', timeout_ms: 5000 });
  const e = await got;
  assert.equal(e.code, 'E_BUSY'); assert.equal(e.detail.op, 'stop');
  assert.equal((await refusal(s2.m.message({ worker_id: 'w1', text: 'x', interrupt: true }))).code, 'E_SUBSTRATE', 'stopped');

  const s3 = setup(t, 'run-int-dead');
  await spawn1(s3.m, s3.worktree);
  await s3.m._waitTurn('w1', 20000);
  assert.ok(require('../crash.cjs').crash(s3.m._worker('w1').child));
  assert.ok(await s3.m._waitExit('w1', 20000));
  assert.equal((await refusal(s3.m.message({ worker_id: 'w1', text: 'x', interrupt: true }))).code, 'E_SUBSTRATE', 'dead');
});

test('a Codex worker with interrupt is refused, naming worker_stop then worker_restart, and no process is started; the plain message still works', async (t) => {
  const { m, worktree } = setup(t, 'run-int-codex', { FAKE_CODEX_TURN_MS: '300' });
  await m.spawn({ substrate: 'codex', worktree, prompt: 'one turn', worker_id: 'w1' });
  await m.wait({ worker_ids: ['w1'], timeout_ms: 20000 });
  assert.ok(await m._waitExit('w1', 20000));
  const w = m._worker('w1');
  await w.queue;
  const launches = w.launches;
  const e = await refusal(m.message({ worker_id: 'w1', text: 'cut it', interrupt: true }));
  assert.equal(e.code, 'E_SUBSTRATE');
  assert.match(e.message, /interrupt is not built for codex/);
  assert.match(e.message, /worker_stop, then worker_restart/);
  assert.deepEqual(e.detail.use, ['worker_stop', 'worker_restart']);
  assert.equal(w.launches, launches, 'the refusal started no turn');
  const a = await m.message({ worker_id: 'w1', text: 'plain' });
  assert.equal(a.channel, 'codex-resume');
});

test('interrupt must be a boolean', async (t) => {
  const { m, worktree } = setup(t, 'run-int-args');
  await spawn1(m, worktree);
  await m._waitTurn('w1', 20000);
  const e = await refusal(m.message({ worker_id: 'w1', text: 'x', interrupt: 'yes' }));
  assert.equal(e.code, 'E_ARGS');
});
