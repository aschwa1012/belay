'use strict';
require('../helpers/tmp.cjs');
// worker-row-queued-turn.test.cjs: the worker row tells the truth about a turn the stream opened. A text written while the model is generating, with no tool call open, is
// queued: it runs as a new turn after the running turn's `result`, opened by the stream's own init and never by a write of belay's. The row's `mid_turn` must say 1 through
// that turn and its refresh rows must be written, or the lease keep-alive reads the worker as silent. Each case drives the real run manager with the fake Claude (FAKE_QUEUE:
// what the real binary does with such a text); each wait is on an event of the record. The keep-alive is the real module on an injected clock stepped over the rows the manager wrote.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const W = require('../../src/run/worker.cjs');
const MT = require('../../src/run/midturn.cjs');
const { createKeepalive } = require('../../src/mcp/lease-keepalive.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const RUN = 'run-qt';

function setup(t, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-qturn-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const vars = { BELAY_TEST_MODE: '1', BELAY_ROW_REFRESH_MS: '300', FAKE_HEARTBEAT_MS: '100', ...env };
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  return { core, m, worktree: fwd(path.join(d, 'wt')) };
}
async function until(fn, ms = 30000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 10)); }
}
const QUEUED = { FAKE_QUEUE: '1', FAKE_TOOL_USES: '0', FAKE_ANSWER_DELAY_MS: '2500' };

// Turn 1 running, then the next task written mid-turn: queued to turn 2, which the stream opens. -> { w, core, m, t1end } with turn 2 running 1.5 s.
async function turnTwo(t, env = QUEUED) {
  const s = setup(t, env);
  await s.m.spawn({ substrate: 'claude-code', worktree: s.worktree, prompt: 'turn one (the current review)', worker_id: 'w1' });
  const w = s.m._worker('w1');
  await until(() => w.readyAt);
  await until(() => w.lastEventAt >= w.readyAt + 800);
  const a = await s.m.message({ worker_id: 'w1', text: 'task review-2 lease=L2. (the next review)' });
  assert.strictEqual(a.mid_turn, true, 'the write was mid-turn');
  await until(() => w.turns === 1); await w.queue; // turn 1's result; turn 2 then opens on the stream
  await until(() => w.streamTurnOpen === true && w.turns === 1);
  const t5 = Date.now();
  await until(() => w.lastEventAt >= t5 + 1500);
  await w.queue;
  return { ...s, w, t1end: w.lastTurnEndAt };
}

test('the lease: a queued turn longer than the lease keeps it (the keep-alive reads a row that is refreshed)', async (t) => {
  // The keep-alive runs on an injected clock stepped over the rows the manager really wrote (each tick at a row's own written_at, with the age read from that row's last_event_at),
  // so a stall of the host cannot fail the keep-alive itself. The turn is longer than the lease (6.5 s) and the rows are refreshed every 300 ms, so a gap of over 5 s in the rows,
  // which only a host stall that long could make, is what would fail it.
  const { core, w, t1end } = await turnTwo(t, { ...QUEUED, FAKE_ANSWER_DELAY_MS: '7500' });
  await until(() => w.turns === 2); await w.queue;
  const TTL = 6500;
  const rows = core.rowsFor('w1').filter((r) => r.written_at > t1end && r.state === 'running' && r.mid_turn === 1);
  assert.ok(rows.length > 3, 'refresh rows were written through turn 2');
  const g = rows[0].written_at;
  assert.ok(rows[rows.length - 1].written_at - g > TTL, 'the turn outlasted the lease');
  const lease = { id: 'L2', task_id: 'RX', holder: 'w1', holder_role: 'worker', released_at: null, granted_at: g, ttl_ms: TTL, expires_at: g + TTL };
  let at = g, row = rows[0];
  const call = async (method, args) => {
    if (method === 'task.list') return { tasks: [{ id: 'RX', lease: { ...lease } }] };
    if (method === 'worker.get') return { id: 'w1', state: row.state, pid: process.pid, last_event_age_ms: at - row.last_event_at };
    if (method === 'lease.renew') { lease.expires_at = at + args.ttl_ms; return { ...lease }; }
    throw new Error(method);
  };
  const ka = createKeepalive({ call, workerId: 'w1', now: () => at, pidAlive: () => true });
  const actions = [];
  for (const r of rows) { row = r; at = r.written_at; for (const e of await ka.tick()) actions.push(`${e.action}:${e.reason}`); }
  assert.ok(!actions.some((a) => /silent|no-lease/.test(a)), actions.join(' '));
  assert.ok(actions.some((a) => a.startsWith('renewed')), actions.join(' '));
  assert.ok(lease.expires_at > at, 'the lease is still held at the last row');
});

test('the flag does not stick: it is 1 only on a live row while a turn runs, and a stream that stops, a death, a pause, a park, a stop or a restart clear it', async (t) => {
  const { m, worktree } = setup(t, { FAKE_TOOL_USES: '0' });
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1' });
  await m._waitTurn('w1', 20000);
  const w = m._worker('w1'), ctx = { runId: RUN, adapterPid: process.pid };
  w.turnEnded = true; w.streamTurnOpen = true; // a turn the stream opened, belay wrote nothing into
  for (const [state, want] of [['running', 1], ['starting', 1], ['paused', 0], ['stopping', 0], ['stopped', 0], ['dead', 0], ['idle', 0]]) assert.strictEqual(W.rowOf(w, state, ctx).mid_turn, want, state);
  MT.onEvent(w, { kind: 'turn_end', at: Date.now() }); // its result: the stream stops showing a turn
  assert.strictEqual(W.rowOf(w, 'running', ctx).mid_turn, 0, 'result');
  w.streamTurnOpen = true; MT.onEvent(w, { kind: 'turn_failed', at: Date.now() });
  assert.strictEqual(W.rowOf(w, 'running', ctx).mid_turn, 0, 'a failed turn');
  w.streamTurnOpen = true; MT.reset(w); // a new process (restart, relaunch): no turn is open
  assert.strictEqual(W.rowOf(w, 'running', ctx).mid_turn, 0, 'restart');
});
