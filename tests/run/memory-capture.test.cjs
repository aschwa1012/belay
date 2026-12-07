'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-capture.test.cjs — what a turn's memory jobs need from the turn itself (ADR 0041 decision 7): its own numbers, read at
// its turn_end; a plan only when a lever has a job to do; and nothing queued, sent or recorded once shutdown has closed the flag.

const test = require('node:test');
const assert = require('node:assert');

const MC = require('../../src/run/memory-capture.cjs');
const TR = require('../../src/run/turn-record.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const worker = (over = {}) => ({ id: 'w1', taskId: 't1', turns: 4, lastTurnUsage: { input_tokens: 3 }, costUsd: 0.5, pid: 99, substrate: 'claude-code', initModel: 'claude-x', model: 'other', lastAssistantText: 'earlier text', ...over });

test('the snapshot is taken at turn end: turn, usage, cost, pid, substrate, model, task, worker and final text', () => {
  assert.deepStrictEqual(MC.snapshotOf(worker(), { text: 'turn text' }), {
    turn: 4, usage: { input_tokens: 3 }, cost: 0.5, costBase: 0, pid: 99, substrate: 'claude-code', model: 'claude-x', taskId: 't1', workerId: 'w1', since: 0, until: 0, finalText: 'turn text',
  });
  const bare = MC.snapshotOf({ turns: 1, id: 'w2' }, null);
  assert.deepStrictEqual(bare, { turn: 1, usage: null, cost: undefined, costBase: 0, pid: undefined, substrate: undefined, model: null, taskId: null, workerId: 'w2', since: 0, until: 0, finalText: '' });
  assert.strictEqual(MC.snapshotOf({ turns: 1, id: 'w2', lastAssistantText: 'tail' }, { text: '' }).finalText, 'tail');
});

test('plan is null when no lever has a job, and carries the turn\'s numbers when one has', () => {
  const e = { kind: 'turn_end', text: 'x' };
  for (const lv of [undefined, null, { ...DEFAULTS }, { ...DEFAULTS, alpha: 0.7, first_message_index: true }]) assert.strictEqual(MC.plan(worker(), e, { memoryLevers: lv }), null, JSON.stringify(lv));
  for (const job of [{ cost_ledger: true }, { notes: true, project: 'p' }]) {
    const p = MC.plan(worker(), e, { memoryLevers: { ...DEFAULTS, ...job } });
    assert.ok(p && p.snap.turn === 4 && p.snap.finalText === 'x', JSON.stringify(job));
  }
});

test('a turn with the job levers off queues nothing and sends nothing; its text goes in the bounded recent-turns record', async () => {
  const sent = [];
  const core = new Proxy({}, { get: (_, k) => { sent.push(String(k)); throw new Error('the core must not be touched'); } });
  const ctx = { core, shutdownFlags: { closed: false }, memoryLevers: { ...DEFAULTS } };
  const w = worker({ turns: 0 });
  for (let i = 1; i <= 12; i += 1) {
    w.turns = i;
    TR.queueMemory(w, { kind: 'turn_end', text: `turn ${i} ${'y'.repeat(300)}` }, ctx, 4000, null);
  }
  assert.strictEqual(w.memoryQueue, undefined, 'nothing was queued');
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(w.recentTurns.length, 10, 'the record keeps the last ten');
  assert.deepStrictEqual([w.recentTurns[0].turn, w.recentTurns[9].turn], [3, 12]);
  assert.ok(w.recentTurns.every((t) => t.text.length <= 160));
});

test('finish hands the turn to the jobs once; a closed flag sends nothing and names the drop; a jobs module that throws is named', async () => {
  const seen = [];
  const jobs = { afterTurn: (w, ctx, a) => { seen.push(a); } };
  const ctx = { shutdownFlags: { closed: false }, modules: { jobs }, memoryLevers: { ...DEFAULTS, cost_ledger: true } };
  const w = worker();
  const p = MC.plan(w, { kind: 'turn_end', text: 'x' }, ctx);
  await MC.finish(w, { kind: 'turn_end' }, ctx, p, { checkpointId: 'c1' });
  assert.deepStrictEqual(seen.map((a) => [a.checkpointId, a.snap.turn]), [['c1', 4]]);
  const bad = { ...ctx, modules: { jobs: { afterTurn: () => { throw Object.assign(new Error('boom'), { code: 'E_X' }); } } } };
  await MC.finish(w, { kind: 'turn_end' }, bad, p, {});
  assert.deepStrictEqual(w.lastError, { where: 'memory.afterTurn', code: 'E_X', message: 'boom' });
  const closed = { ...ctx, shutdownFlags: { closed: true } };
  await MC.finish(w, { kind: 'turn_end' }, closed, p, {});
  assert.strictEqual(seen.length, 1, 'nothing was sent after the close');
  assert.deepStrictEqual(w.lastError, { where: 'after-shutdown', state: 'turn-memory' });
});
