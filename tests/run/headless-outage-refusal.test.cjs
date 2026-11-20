'use strict';
require('../helpers/tmp.cjs');
// A refusal a healthy store answers (a core error with an ordinary code) is not a failure to read it: the headless outage wake counts only failed reads. The snapshot still
// reads as unknown facts (`readFailed`, `failed`) to the other readers: a refused read is [] there, never known facts.
const test = require('node:test');
const assert = require('node:assert');
const { err } = require('../../src/core/errors.cjs');
const HO = require('../../src/run/headless-outage.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const TH = SQ.STALL_WAKE_MS;
const refusal = () => err('E_BUSY', 'a merge is already running');
const coreOf = (over) => ({ task: { list: async () => ({ tasks: [] }) }, integration: { list: async () => ({ integrations: [] }) }, ...over });
async function snapOf(core) { const w = PW.createPolicyWatcher({ core, runId: 'r1', enabled: true }); await w.poll(new Map()); return w.snapshot(); }
const rig = () => { const clock = { t: 1000000 }, wakes = []; return { clock, wakes, o: HO.create({ runId: 'r1', now: () => clock.t, writeWake: (ev) => wakes.push(ev) }) }; };
function lasts(r, snap, mins = 30) { for (let i = 0; i <= mins * 6; i++) { r.o.read(snap); r.clock.t += 10000; } }

test('a refused integration read raises no outage wake however long it lasts, and the snapshot still reads as unknown facts', async () => {
  const snap = await snapOf(coreOf({ integration: { list: async () => { throw refusal(); } } }));
  assert.strictEqual(snap.readFailed, true);
  assert.deepStrictEqual(snap.integrations, []);
  assert.strictEqual(snap.refusedOnly, true);
  assert.strictEqual(SQ.usable(snap), false); // the stall watcher does not act on it
  const r = rig(); lasts(r, snap, 30);
  assert.strictEqual(r.wakes.length, 0);
});

test('a refused task.list read raises no outage wake, and the snapshot stays failed', async () => {
  const snap = await snapOf(coreOf({ task: { list: async () => { throw refusal(); } } }));
  assert.strictEqual(snap.failed, true);
  const r = rig(); lasts(r, snap, 30);
  assert.strictEqual(r.wakes.length, 0);
});

test('a refused worker.list read raises no outage wake', () => {
  const r = rig();
  for (let i = 0; i <= 200; i++) { r.o.failed(refusal()); r.clock.t += 10000; }
  assert.strictEqual(r.wakes.length, 0);
});

test('a real read failure still raises the wake (a pipe error, the owner lost, a timeout, a failed task.list)', async () => {
  for (const e of [Object.assign(new Error('pipe wedged'), { code: 'E_PIPE' }), err('E_OWNER_LOST', 'owner lost'), err('E_TIMEOUT', 'timed out'), new Error('no code at all')]) {
    const snap = await snapOf(coreOf({ integration: { list: async () => { throw e; } } }));
    assert.strictEqual(snap.readFailed, true); assert.ok(!snap.refusedOnly);
    const r = rig(); lasts(r, snap, 3);
    assert.strictEqual(r.wakes.length, 1, String(e.code || e.message));
    const t = await snapOf(coreOf({ task: { list: async () => { throw e; } } }));
    assert.strictEqual(t.failed, true); assert.ok(!t.refused);
    const r2 = rig(); lasts(r2, t, 3);
    assert.strictEqual(r2.wakes.length, 1);
  }
  assert.ok(TH > 0);
});

test('a refusal beside a worker.list that is never read stays refusedOnly (the worker read is taken only while a builder may be open)', async () => {
  const snap = await snapOf(coreOf({ integration: { list: async () => { throw refusal(); } }, worker: { list: async () => { throw new Error('boom'); } } }));
  assert.strictEqual(snap.readFailed, true); assert.strictEqual(snap.refusedOnly, true); // the worker read is only taken while a builder may have been left open: none here
});
