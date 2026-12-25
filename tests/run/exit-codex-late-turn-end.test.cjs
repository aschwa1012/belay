'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// exit-codex-late-turn-end.test.cjs — the rows of one Codex process life are consistent whatever the order of its exit, its turn_end and the
// slow lookups (base sha, creation time, head) that restate a row. Each interleaving is forced on a stub record with the timers mocked:
// no process, no sleep. The child's close is delivered with the turn_end, as a late stdout chunk delivers them (the stream's end follows it).

const { test, mock } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const EX = require('../../src/run/exit.cjs');
const WR = require('../../src/run/write-row.cjs');
const W = require('../../src/run/worker.cjs');
const LH = require('../../src/run/late-handback.cjs');

const BOUND = EX.EXIT_CLOSE_BOUND_MS;
const TURN_END = { kind: 'turn_end', usage: { input_tokens: 1, output_tokens: 1 } };

function setup(over = {}) {
  const child = new EventEmitter(); child.stdout = child.stderr = child.stdin = null;
  const rows = [];
  const w = {
    id: 'cx1', substrate: 'codex', state: 'running', turnEnded: false, pendingTurnEnd: null, stopRequested: false, parkRequested: null, settled: false, child,
    exitCode: null, exitSignal: null, pidGoneAt: null, pidGonePid: null, pid: 1, pidCreated: 5, launches: 1, queue: Promise.resolve(), turns: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, filesTouched: new Set(), digest: [], turnWaiters: [], exitWaiters: [], readyWaiters: [],
    baseSha: 'abc', lastRowHadBase: false, lastRowHadPidCreated: false, ...over,
  };
  const ctx = { writeRow: async (_w, state) => { rows.push(state); w.state = state; }, shutdownFlags: { closed: true }, core: {} };
  return { w, ctx, rows, child };
}
// The two lookups that land while the exit is being decided, each restating the current state (write-row.cjs).
const restate = (w, ctx) => { WR.restateBase(w, ctx); WR.restatePidCreated(w, ctx); };
// What the stdout parser does with a turn_end chunk (worker.cjs), then the stream's close.
const deliverTurnEnd = (w, ctx, child) => { w.pendingTurnEnd = TURN_END; w.queue = w.queue.then(() => W.onTurnEnd(w, TURN_END, ctx)); if (child) child.emit('close'); };

for (const lag of [300, 2500]) {
  test(`a clean exit whose turn_end is delivered ${lag} ms late, with slow restating lookups, writes idle once and never dead (${lag})`, async (t) => {
    mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
    const { w, ctx, rows, child } = setup();
    EX.settle(w, 0, null, 'exit-event', ctx);
    restate(w, ctx); await w.queue;
    mock.timers.tick(lag); // the bound fires inside this for 2500: the decision stays open
    restate(w, ctx); await w.queue;
    assert.deepStrictEqual(rows, [], 'no row is written while the exit is undecided');
    deliverTurnEnd(w, ctx, child); await w.queue;
    assert.deepStrictEqual(rows, ['idle']);
    assert.deepStrictEqual([w.settledState, w.exitUndecided], ['idle', false]);
    mock.timers.tick(10 * BOUND); await w.queue;
    assert.deepStrictEqual(rows, ['idle'], 'the backstop timers did not decide again');
  });
}

test('a clean exit with no turn_end ever is dead at the close, or one bound after the first if no close comes, with nothing written before', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  const a = setup();
  EX.settle(a.w, 0, null, 'exit-event', a.ctx); restate(a.w, a.ctx); await a.w.queue;
  assert.deepStrictEqual(a.rows, []);
  a.child.emit('close'); await a.w.queue;
  assert.deepStrictEqual(a.rows, ['dead']);
  assert.strictEqual(a.w.settledState, 'dead');
  const b = setup();
  EX.settle(b.w, 0, null, 'exit-event', b.ctx); restate(b.w, b.ctx);
  mock.timers.tick(BOUND); await b.w.queue;
  assert.deepStrictEqual(b.rows, [], 'the first bound only forces the close');
  mock.timers.tick(BOUND); await b.w.queue;
  assert.deepStrictEqual(b.rows, ['dead'], 'the backstop decides');
  restate(b.w, b.ctx); await b.w.queue;
  assert.ok(b.rows.every((s) => s === 'dead'), 'a restatement after the decision is the decided state');
});

test('a non-zero exit is dead, at once after a turn_end or a turn.failed and else at the close, and a turn_end parsed after it writes nothing over it', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  for (const [before, late] of [[null, false], [{ pendingTurnEnd: TURN_END }, false], [{ turnError: { turn: 1, subtype: null } }, false], [null, true]]) {
    const { w, ctx, rows, child } = setup(before || {});
    EX.settle(w, 1, null, 'exit-event', ctx); restate(w, ctx); await w.queue;
    if (before) assert.strictEqual(rows[0], 'dead', JSON.stringify(before)); else assert.deepStrictEqual(rows, [], 'the reason can still be in the pipe');
    if (late) deliverTurnEnd(w, ctx, child); else child.emit('close');
    await w.queue;
    assert.ok(rows.length >= 1 && rows.every((s) => s === 'dead'), `exit 1, turn_end delivered late: ${late}, rows ${rows}`);
    assert.strictEqual(w.exitCode, 1);
  }
});

test('a stop asked for while the exit is undecided is written stopped, never idle', async () => {
  const { w, ctx, rows, child } = setup();
  EX.settle(w, 0, null, 'exit-event', ctx); restate(w, ctx);
  w.stopRequested = true;
  deliverTurnEnd(w, ctx, child); await w.queue;
  assert.ok(rows.length >= 1 && rows.every((s) => s === 'stopped'), `rows ${rows}`);
});

test('a parked process is written paused and a turn_end delivered after its exit writes nothing', async () => {
  const { w, ctx, rows, child } = setup({ parkRequested: { at: 1, by: 't', resultsSeen: [] } });
  EX.settle(w, 0, null, 'exit-event', ctx); await w.queue;
  deliverTurnEnd(w, ctx, child); await w.queue;
  assert.deepStrictEqual(rows, ['paused']);
});

test('a death is not announced to the late hand-back check while the exit is undecided', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset());
  const { w, ctx, child } = setup();
  EX.settle(w, 0, null, 'exit-event', ctx);
  LH.check(w, ctx);
  assert.strictEqual(w.lateHandback, undefined, 'the check did not open its window on a tentative death');
  child.emit('close'); await w.queue;
  LH.check(w, ctx);
  assert.ok(w.lateHandback, 'it does once the death is decided');
});
