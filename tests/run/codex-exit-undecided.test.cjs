'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// A Codex worker whose process exit is seen before the stdout chunk that carries its turn end: the exit is undecided (the decision is
// taken at the child's close, exit.cjs), and the spawn must wait for it. Without that wait the start fails E_NO_READY for a worker that
// did its turn, a `dead` row releases its lease, and the decision then writes `idle` over it.
//
// The ordering is forced by a seam on child_process.spawn (wrapped before src loads, as process.cjs destructures it): for the fake Codex
// child only, every stdout event from the turn-end chunk on is held until the child's `exit` has fired, then released, and the child's
// `close` follows it. No load, no sleep standing in for an event.

const cp = require('node:child_process');
const hold = { on: false, ms: 50, notes: [] };
const realSpawn = cp.spawn;
cp.spawn = function (exe, args, opts) {
  const child = realSpawn.call(this, exe, args, opts);
  if (!hold.on || !(args || []).join(' ').includes('fake-codex')) return child;
  let exited = false; let holding = false; const held = []; let closeHeld = null;
  const emitOut = child.stdout.emit; const emitChild = child.emit;
  const release = () => { for (const [ev, a] of held.splice(0)) emitOut.call(child.stdout, ev, ...a); setImmediate(() => { if (closeHeld) { const a = closeHeld; closeHeld = null; emitChild.call(child, 'close', ...a); } }); };
  child.once('exit', () => { exited = true; hold.notes.push('exit'); if (hold.manual) hold.release = release; else if (held.length) setTimeout(release, hold.ms); });
  child.emit = function (ev, ...a) {
    if (ev === 'close' && held.length) { closeHeld = a; return true; }
    return emitChild.call(this, ev, ...a);
  };
  child.stdout.emit = function (ev, ...a) {
    if (ev === 'data' || ev === 'end') {
      if (ev === 'data' && !holding && /turn\.(completed|failed)/.test(String(a[0]))) {
        // lines before the turn end (thread.started can share its chunk) go through now; the turn-end line itself is held
        const text = String(a[0]); const at = text.lastIndexOf('\n', text.search(/turn\.(completed|failed)/)) + 1;
        holding = true;
        if (at > 0) { emitOut.call(this, 'data', Buffer.from(text.slice(0, at))); a = [Buffer.from(text.slice(at))]; }
      }
      if (holding && !exited) { held.push([ev, a]); return true; }
    }
    return emitOut.call(this, ev, ...a);
  };
  return child;
};

const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const W = require('../../src/run/worker.cjs');
const P = require('../../src/run/process.cjs');
const EX = require('../../src/run/exit.cjs');
const WW = require('../../src/run/worker-waits.cjs');
const WK = require('../../src/run/wake.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').split(path.sep).join('/');

test('a Codex turn whose exit event precedes its turn-end line starts idle: no E_NO_READY and no dead row', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-undec-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxu', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  process.env.FAKE_CODEX_TURN_MS = '60';
  hold.on = true; hold.notes.length = 0;
  // The running row is written straight after noteInit: parked until the pid is gone (a sleeping, bounded wait), so that write meets a dead pid.
  const noteInit = W.noteInit;
  W.noteInit = (w, ready) => {
    const gate = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 500 && P.pidAlive(w.pid); i++) Atomics.wait(gate, 0, 0, 10);
    return noteInit(w, ready);
  };
  try {
    const row = await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'cxu1' });
    assert.deepStrictEqual(hold.notes, ['exit'], 'the seam held the turn end until the exit event had fired');
    assert.strictEqual(row.state, 'idle', JSON.stringify(row));
    const states = core.rowsFor('cxu1').map((r) => r.state);
    assert.ok(!states.includes('dead'), `a dead row was written: ${states}`);
    assert.strictEqual(states[states.length - 1], 'idle', `rows ${states}`);
  } finally { hold.on = false; W.noteInit = noteInit; delete process.env.FAKE_CODEX_TURN_MS; await m.shutdown().catch(() => {}); cleanup(data); }
});

test('a Codex turn that fails is on the row of the death, though its line is read after the exit: the wake names the cause, and the last reply is Codex\'s message', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-fail-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxf', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const said = "You've hit your usage limit. Try again later.";
  const row = () => core.currentWorker('cxf1');
  process.env.FAKE_CODEX_TURN_MS = '60';
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'cxf1' });
    await waitFor(() => row().state === 'idle' && !P.pidAlive(row().pid) && m._worker('cxf1').settled, { deadlineMs: 20000, label: 'the first turn over and its process gone' });
    process.env.FAKE_CODEX_FAIL_MESSAGE = said;
    hold.on = true; hold.notes.length = 0;
    await m.message({ worker_id: 'cxf1', text: 'two' });
    await waitFor(() => row().state === 'dead', { deadlineMs: 20000, label: 'the death' });
    assert.deepStrictEqual(hold.notes, ['exit'], 'the seam held the failure until the exit event had fired');
    const dead = core.rowsFor('cxf1').filter((r) => r.state === 'dead');
    assert.deepStrictEqual([dead[0].turns, dead[0].turn_error], [1, { turn: 2, subtype: null, cause: 'usage_limit' }], 'the first dead row already says why');
    const { events } = WK.diffWorkers({ prev: { cxf1: { turns: 1, state: 'running' } }, rows: [dead[0]], runId: 'run-cxf', nowMs: 0, graceMs: 0 });
    assert.deepStrictEqual(events.map((e) => e.event), ['death']);
    assert.match(WK.wakeText(events[0]), /^belay: worker cxf1 died during turn 2 in an error \(usage limit\), exit code 1\..*worker_last_reply/);
    const r = require('../../src/mcp/last-reply.cjs').read(data, 'cxf1');
    assert.deepStrictEqual([r.text, r.is_error], [said, true], 'not the reply of the turn before');
  } finally { hold.on = false; delete process.env.FAKE_CODEX_TURN_MS; delete process.env.FAKE_CODEX_FAIL_MESSAGE; await m.shutdown().catch(() => {}); cleanup(data); }
});

test('the failed turn of a process that a message has replaced, read only then, does not mark the new process', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-late-')).split(path.sep).join('/');
  const worktree = `${data}/wt`, gate = `${data}/gate`;
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxl', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const row = () => core.currentWorker('cxl1'), rec = () => m._worker('cxl1');
  process.env.FAKE_CODEX_TURN_MS = '60';
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'cxl1' });
    await waitFor(() => row().state === 'idle' && rec().settled, { deadlineMs: 20000, label: 'the first turn over' });
    process.env.FAKE_CODEX_FAIL_MESSAGE = "You've hit your usage limit.";
    hold.on = true; hold.manual = true; hold.release = null;
    await m.message({ worker_id: 'cxl1', text: 'two' });
    await waitFor(() => hold.release && rec().settled, { deadlineMs: 20000, label: 'the failing exit, its line still unread' });
    delete process.env.FAKE_CODEX_FAIL_MESSAGE; hold.on = false; process.env.FAKE_CODEX_GATE_FILE = gate;
    const { pid } = await m.message({ worker_id: 'cxl1', text: 'three' });
    hold.release();
    assert.strictEqual(rec().lastError.where, 'turn', 'the old line was read now');
    assert.strictEqual(rec().turnError, null);
    fs.writeFileSync(gate, '');
    await waitFor(() => row().state === 'idle' && row().pid === pid, { deadlineMs: 20000, label: 'the new turn over' });
    assert.ok(core.rowsFor('cxl1').filter((r) => r.pid === pid).every((r) => !r.turn_error), 'no row of the new process carries it');
  } finally { hold.on = false; hold.manual = false; for (const k of ['FAKE_CODEX_TURN_MS', 'FAKE_CODEX_FAIL_MESSAGE', 'FAKE_CODEX_GATE_FILE']) delete process.env[k]; await m.shutdown().catch(() => {}); cleanup(data); }
});

test('the end of the run while a failing exit waits for its reason: the shutdown waits for the row, which is a death with its cause and no stop', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-end-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxe', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  process.env.FAKE_CODEX_TURN_MS = '60';
  let end = null;
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'cxe1' });
    await waitFor(() => core.currentWorker('cxe1').state === 'idle' && m._worker('cxe1').settled, { deadlineMs: 20000, label: 'the first turn over' });
    process.env.FAKE_CODEX_FAIL_MESSAGE = "You've hit your usage limit.";
    hold.on = true; hold.manual = true; hold.release = null;
    const { pid } = await m.message({ worker_id: 'cxe1', text: 'two' });
    await waitFor(() => hold.release && m._worker('cxe1').settled, { deadlineMs: 20000, label: 'the failing exit, its line still unread' });
    let over = false;
    end = m.shutdown().then((r) => { over = true; return r; });
    await waitFor(() => (m._worker('cxe1').undecidedWaiters || []).length === 1, { deadlineMs: 5000, label: 'the shutdown waiting for the row' });
    const ended = () => core.rowsFor('cxe1').filter((r) => r.pid === pid && !['starting', 'running'].includes(r.state));
    assert.deepStrictEqual([over, ended().length], [false, 0]);
    hold.release();
    await end;
    assert.ok(ended().length >= 1 && ended().every((r) => r.state === 'dead' && r.turn_error && r.turn_error.cause === 'usage_limit' && !r.stopped_by), JSON.stringify(ended().map((r) => [r.state, r.turn_error, r.stopped_by])));
  } finally { hold.on = false; hold.manual = false; for (const k of ['FAKE_CODEX_TURN_MS', 'FAKE_CODEX_FAIL_MESSAGE']) delete process.env[k]; await (end || m.shutdown()).catch(() => {}); cleanup(data); }
});

test('a stop asked for while a failing exit waits for its reason leaves it a death, written before the stop answers', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  const { w, ctx, rows, child } = undecided();
  EX.settle(w, 1, null, 'exit-event', ctx);
  const stop = require('../../src/run/do-stop.cjs').createDoStop({ ctx, writeRow: ctx.writeRow })(w, 'graceful', 1000, { by: 'operator' });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual([rows, !!w.stopRequested], [[], false], 'the stop waits');
  child.emit('close');
  assert.strictEqual((await stop).already_exited, true);
  assert.deepStrictEqual([rows, w.settledState, w.stoppedBy], [['dead'], 'dead', undefined]);
});

function undecided() {
  const child = new EventEmitter(); child.stdout = child.stderr = child.stdin = null;
  const rows = [];
  const w = {
    id: 'cx1', substrate: 'codex', state: 'starting', turnEnded: false, pendingTurnEnd: null, stopRequested: false, parkRequested: null, settled: false, child,
    exitCode: null, exitSignal: null, pidGoneAt: null, pidGonePid: null, pid: 1, pidCreated: 5, launches: 1, queue: Promise.resolve(), turns: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, filesTouched: new Set(), digest: [], turnWaiters: [], exitWaiters: [], readyWaiters: [],
    baseSha: 'abc', lastRowHadBase: false, lastRowHadPidCreated: false,
  };
  const ctx = { writeRow: async (_w, state) => { rows.push(state); w.state = state; }, shutdownFlags: { closed: true }, core: {} };
  return { w, ctx, rows, child };
}

test('awaitSettled waits for an undecided exit and returns once the close decides it', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  const { w, ctx, rows, child } = undecided();
  EX.settle(w, 0, null, 'exit-event', ctx);
  assert.strictEqual(w.exitUndecided, true);
  let done = false;
  const p = WW.awaitSettled(w).then(() => { done = true; });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(done, false, 'still waiting while the exit is undecided');
  w.pendingTurnEnd = { kind: 'turn_end' }; // the held turn-end line arrives, then the stream's close
  child.emit('close');
  await p;
  assert.deepStrictEqual(rows, ['idle']);
  assert.strictEqual(w.state, 'idle');
});

test('awaitSettled stays bounded when the exit is never decided by a close: the two bounds end it, with a dead decision', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  const { w, ctx, rows } = undecided();
  EX.settle(w, 0, null, 'exit-event', ctx);
  let done = false;
  const p = WW.awaitSettled(w).then(() => { done = true; });
  mock.timers.tick(EX.EXIT_CLOSE_BOUND_MS);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(done, false, 'the first bound only forces the close');
  mock.timers.tick(EX.EXIT_CLOSE_BOUND_MS);
  await p;
  assert.deepStrictEqual(rows, ['dead']);
  assert.strictEqual(w.exitUndecided, false);
});
