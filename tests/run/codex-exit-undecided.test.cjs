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
  child.once('exit', () => { exited = true; hold.notes.push('exit'); if (held.length) setTimeout(release, hold.ms); });
  child.emit = function (ev, ...a) {
    if (ev === 'close' && held.length) { closeHeld = a; return true; }
    return emitChild.call(this, ev, ...a);
  };
  child.stdout.emit = function (ev, ...a) {
    if (ev === 'data' || ev === 'end') {
      if (ev === 'data' && !holding && String(a[0]).includes('turn.completed')) {
        // lines before the turn end (thread.started can share its chunk) go through now; the turn-end line itself is held
        const text = String(a[0]); const at = text.lastIndexOf('\n', text.indexOf('turn.completed')) + 1;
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
