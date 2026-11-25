'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// exit-codex-pending-turn.test.cjs — a Codex process that ends cleanly after its turn_end was parsed but before the queued turn record ran
// (turnEnded is set there, behind earlier row writes) is between turns, never dead. The interleaving is forced on a stub record: no process.

const test = require('node:test');
const assert = require('node:assert');
const EX = require('../../src/run/exit.cjs');

const stub = (over = {}) => ({
  substrate: 'codex', turnEnded: false, pendingTurnEnd: null, stopRequested: false, parkRequested: null, settled: false, child: null,
  exitCode: null, exitSignal: null, pidGoneAt: null, pidGonePid: null, pid: 1, launches: 1, queue: Promise.resolve(),
  turnWaiters: [], exitWaiters: [], readyWaiters: [], ...over,
});
async function settleWith(over, code) {
  const w = stub(over); const rows = [];
  EX.settle(w, code, null, 'exit-event', { writeRow: async (_w, state) => { rows.push(state); } });
  await w.queue;
  return rows;
}

test('a clean exit while the turn_end is parsed but not yet recorded writes idle, not dead', async () => {
  assert.deepStrictEqual(await settleWith({ pendingTurnEnd: { kind: 'turn_end' } }, 0), ['idle']);
});

test('a clean exit with no turn_end at all is still dead, and a non-zero exit after a pending turn_end too', async () => {
  assert.deepStrictEqual(await settleWith({}, 0), ['dead']);
  assert.deepStrictEqual(await settleWith({ pendingTurnEnd: { kind: 'turn_end' } }, 1), ['dead']);
});

test('a clean exit handled before the turn_end is parsed is decided at the child\'s close: idle when a turn_end was parsed by then, dead when none was', async () => {
  const { EventEmitter } = require('node:events');
  for (const [parsed, want] of [[true, 'idle'], [false, 'dead']]) {
    const child = new EventEmitter(); child.stdout = child.stderr = child.stdin = null;
    const w = stub({ child }); const rows = [];
    EX.settle(w, 0, null, 'exit-event', { writeRow: async (_w, state) => { rows.push(state); } });
    await w.queue;
    assert.deepStrictEqual(rows, [], 'nothing is written before the streams close');
    if (parsed) w.pendingTurnEnd = { kind: 'turn_end' }; // the stdout turn_end is ingested after the exit event
    child.emit('close');
    await w.queue;
    assert.deepStrictEqual(rows, [want]);
    assert.strictEqual(w.settledState, want);
  }
});
