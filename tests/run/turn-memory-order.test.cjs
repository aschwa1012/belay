'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// turn-memory-order.test.cjs — the turn's queued memory work (ADR 0041 decisions 6 and 7) against two races.
// (1) A later turn_end lands while an earlier turn's usage write is still in flight: each turn's usage row must carry
// that turn's own numbers, snapshotted when it ended, never the counters the record holds by the time the queued
// work runs. (2) Shutdown closes the flag while a usage write is in flight: the write already sent lands, nothing
// else reaches the core (a write would elect a new owner once the old one is stopped), and the drop is named on the record.

const test = require('node:test');
const assert = require('node:assert');

const TR = require('../../src/run/turn-record.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function core({ writeMs = 200, ctxRef }) {
  const calls = [];
  return {
    calls,
    memory: { recordEvent: async (a) => { calls.push({ m: 'recordEvent', kind: a.kind, closed: ctxRef().shutdownFlags.closed }); return a; } },
    usage: { record: async (a) => { calls.push({ m: 'usage', turn: a.turn, out: a.output_tokens, cost: a.cost_usd, closed: ctxRef().shutdownFlags.closed }); await sleep(writeMs); return a; } },
    task: { get: async () => { calls.push({ m: 'task.get' }); return { state: 'assigned' }; } },
  };
}

function setup(levers, opts = {}) {
  let ctx;
  const c = core({ ...opts, ctxRef: () => ctx });
  ctx = { core: c, shutdownFlags: { closed: false }, memoryLevers: { ...DEFAULTS, ...levers } };
  const w = { id: 'w1', taskId: 't1', substrate: 'claude-code', pid: 42, turns: 0, costUsd: 0, lastTurnUsage: null };
  return { ctx, c, w };
}

async function drain(w) {
  for (let i = 0; i < 5; i += 1) { await w.memoryQueue; await sleep(20); }
}

test('legacy: a turn that ends while the previous turn write is in flight: each turn keeps its own number, usage and cost', async () => {
  const { ctx, c, w } = setup({ cost_ledger: true });
  w.turns = 1; w.lastTurnUsage = { input_tokens: 10, output_tokens: 111 }; w.costUsd = 0.1; w.lastAssistantText = 'turn one text';
  TR.queueMemory(w, { kind: 'turn_end', text: 'turn one text' }, ctx, 4000, null);
  await sleep(50); // turn 2 ends while turn 1's write is still in flight
  w.turns = 2; w.lastTurnUsage = { input_tokens: 20, output_tokens: 222 }; w.costUsd = 0.3; w.lastAssistantText = 'turn two text';
  TR.queueMemory(w, { kind: 'turn_end', text: 'turn two text' }, ctx, 4000, null);
  await drain(w);
  const usage = c.calls.filter((x) => x.m === 'usage');
  assert.deepStrictEqual(usage.map((u) => [u.turn, u.out]), [[1, 111], [2, 222]], 'one usage row per turn, with that turn\'s tokens');
  assert.strictEqual(usage[0].cost, 0.1);
  assert.ok(Math.abs(usage[1].cost - 0.2) < 1e-9, 'turn 2 is the delta of the cumulative cost, not the whole of it');
  assert.strictEqual(w.lastError, undefined);
});

test('legacy: shutdown during the usage write, with the owner still there or gone: the write in flight lands, nothing else reaches the core, and the drop is named', async () => {
  for (const ownerGone of [false, true]) {
    const { ctx, c, w } = setup({ cost_ledger: true, notes: true, project: 'p' }, { writeMs: 300 });
    w.turns = 1; w.lastTurnUsage = { output_tokens: 5 }; w.costUsd = 0.01;
    TR.queueMemory(w, { kind: 'turn_end', text: 'hello' }, ctx, 4000, null);
    await sleep(20);
    ctx.shutdownFlags.closed = true; // markClosed
    ctx.shutdownFlags.ownerGone = ownerGone; // a write now could elect a new owner
    await drain(w);
    assert.deepStrictEqual(c.calls.map((x) => x.m), ['usage'], 'the usage row sent at the turn end, ahead of the queue, and nothing after it');
    assert.strictEqual(c.calls[0].closed, false, 'the write was sent before the flag closed');
    assert.strictEqual(w.lastError.where, 'after-shutdown');
  }
});
