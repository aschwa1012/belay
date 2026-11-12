'use strict';
require('../helpers/tmp.cjs');
// rig-teardown.test.cjs — a test that put its adapter away used to throw from its own t.after hook when the sandbox was still held (EBUSY/EPERM on
// Windows, an adapter killed on the 5 s close bound is not gone yet), failing a test whose assertions had passed (seen once under load in
// batch-answer-real.test.cjs). The teardown waits for the process to exit, retries the removal, and leaves a still-held directory to the exit sweep.
// All of it is driven with injected failures: no load, no timing luck.

const test = require('node:test');
const assert = require('node:assert');
const { removeDir, teardown } = require('./rig-teardown.cjs');

const busy = (code = 'EBUSY') => Object.assign(new Error(`${code}: resource busy or locked`), { code });
const flaky = (failures, code) => { const calls = []; return { calls, rm: (p) => { calls.push(p); if (calls.length <= failures) throw busy(code); } }; };

test('removeDir: busy for the first three tries, then removed', () => {
  const f = flaky(3);
  assert.strictEqual(removeDir('/sandbox', { rm: f.rm, wait: () => {} }), true);
  assert.strictEqual(f.calls.length, 4);
});

test('removeDir: EPERM and ENOTEMPTY are retried too; a directory held to the end is reported, not thrown; another error is raised', () => {
  for (const code of ['EPERM', 'ENOTEMPTY', 'EACCES']) assert.strictEqual(removeDir('/sandbox', { rm: flaky(1, code).rm, wait: () => {} }), true, code);
  const held = flaky(1000);
  assert.strictEqual(removeDir('/sandbox', { rm: held.rm, wait: () => {}, tries: 5 }), false);
  assert.strictEqual(held.calls.length, 5);
  assert.throws(() => removeDir('/sandbox', { rm: () => { throw busy('ENOSPC'); }, wait: () => {} }), (e) => e.code === 'ENOSPC');
});

test('teardown: waits for the adapter process to exit before it removes anything, and survives a directory that is busy at first', async () => {
  const order = [];
  let release;
  const exited = new Promise((r) => { release = r; });
  const adapter = { close: async () => { order.push('close'); return 0; }, kill: () => { order.push('kill'); setTimeout(() => { order.push('exited'); release(); }, 30); }, exited };
  const f = flaky(2);
  const removed = await teardown(adapter, '/sandbox', { rm: (p, o) => { order.push('rm'); return f.rm(p, o); }, wait: () => {} });
  assert.strictEqual(removed, true);
  assert.deepStrictEqual(order, ['close', 'kill', 'exited', 'rm', 'rm', 'rm'], 'nothing is removed before the process has exited');
});

test('teardown: an adapter that never exits is given the bound, then the directory is attempted once and left to the sweep if held', async () => {
  const adapter = { close: async () => 0, kill: () => {}, exited: new Promise(() => {}) };
  const held = flaky(1000);
  const removed = await teardown(adapter, '/sandbox', { rm: held.rm, wait: () => {}, tries: 3, exitWaitMs: 40, err: () => {} });
  assert.strictEqual(removed, false);
  assert.strictEqual(held.calls.length, 3);
});

test('teardown: when it gives up (the process never exits, the directory stays held) it says so in one line each, naming the pid and the directory, and does not throw', async () => {
  const lines = [];
  const adapter = { pid: 4242, close: async () => 0, kill: () => {}, exited: new Promise(() => {}) };
  const removed = await teardown(adapter, '/sandbox/held', { rm: flaky(1000).rm, wait: () => {}, tries: 2, exitWaitMs: 20, err: (l) => lines.push(l) });
  assert.strictEqual(removed, false);
  assert.strictEqual(lines.length, 2);
  assert.match(lines[0], /^rig-teardown: adapter pid 4242 did not exit within 20 ms; \/sandbox\/held\b.*\n$/);
  assert.match(lines[1], /^rig-teardown: could not remove \/sandbox\/held \(adapter pid 4242\); left for the exit sweep\n$/);
});

test('teardown: says nothing when the process exits and the directory goes', async () => {
  const lines = [];
  const adapter = { pid: 7, close: async () => 0, kill: () => {}, exited: Promise.resolve(0) };
  assert.strictEqual(await teardown(adapter, '/sandbox', { rm: () => {}, wait: () => {}, err: (l) => lines.push(l) }), true);
  assert.deepStrictEqual(lines, []);
});
