'use strict';
require('../helpers/tmp.cjs');
// defaultKill hands killMany the snapshot the console close holds and annotates each mismatch refusal with the creation time that snapshot found at
// the pid (found_created), which is what lets the reap call a reused pid "not ours" with no snapshot of its own. killMany is stubbed: nothing is killed.
const test = require('node:test');
const assert = require('node:assert');
const PR = require('../../src/core/process.cjs');
const { runCloseStages, defaultKill } = require('../../src/cli/run-close-stages.cjs');
const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');

const SNAP = new Map([[10, { pid: 10, created: 1, image: 'node.exe' }], [12, { pid: 12, created: 999, image: 'chrome.exe' }]]);
const core = { worker: { get: async ({ worker_id }) => ({ worker: { pid: Number(worker_id.slice(1)), pid_created: worker_id === 'w10' ? 1 : 111, pid_image: 'node.exe' } }) } };
async function withKillMany(stub, fn) { const real = PR.killMany; PR.killMany = stub; try { return await fn(); } finally { PR.killMany = real; } }
const verdicts = [{ pid: 10, killed: true, identity: { via: 'created' } },
  { pid: 12, killed: false, refused: 'identity', kind: 'mismatch', detail: 'pid 12 was created at 999, expected 111 (a different process holds the pid)' },
  { pid: 13, killed: false, refused: 'identity', kind: 'absent', detail: 'pid 13 is not in the process snapshot' }];

test('defaultKill passes the console snapshot to killMany and adds found_created to a mismatch refusal only', async () => {
  let asked = 0, targets = null;
  const ce = { snapshot: () => { asked++; return SNAP; } };
  const out = await withKillMany(async (t, opts) => { targets = t; assert.strictEqual(await opts.snapshot(), SNAP, 'the same snapshot the console holds'); return verdicts.map((v) => ({ ...v })); },
    () => defaultKill(core, [{ worker_id: 'w10', pid: 10 }, { worker_id: 'w12', pid: 12 }, { worker_id: 'w13', pid: 13 }], ce));
  assert.strictEqual(asked, 1, 'asked for once, by killMany');
  assert.deepStrictEqual(targets.map((t) => [t.pid, t.created]), [[10, 1], [12, 111], [13, 111]], 'the targets are the recorded rows');
  assert.strictEqual(out.find((k) => k.pid === 12).found_created, 999);
  assert.strictEqual('found_created' in out.find((k) => k.pid === 10), false);
  assert.strictEqual('found_created' in out.find((k) => k.pid === 13), false, 'an absent pid has no creation time to report');
});

test('with no console snapshot killMany gets no snapshot option, and a refusal stays unannotated', async () => {
  let opts = null;
  const out = await withKillMany(async (t, o) => { opts = o; return [verdicts[1]].map((v) => ({ ...v })); }, () => defaultKill(core, [{ worker_id: 'w12', pid: 12 }], null));
  assert.deepStrictEqual(opts, {});
  assert.strictEqual('found_created' in out[0], false);
});

test('through runCloseStages with the real defaultKill: a reused pid beside a killed one is refused, none is a survivor', async () => {
  const procs = new Map([[10, { created: 1 }], [12, { created: 999 }]]);
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT, leftMs: (r = 0) => Math.max(0, 600 - r), snapshot: () => SNAP };
  const seam = { alive: (p) => procs.has(p), now: () => 0, sleep: async () => {}, cutoff: () => new Promise(() => {}), snapshot: () => new Promise(() => {}) };
  const stages = { closeStages: (x) => { x.sink.pids.push({ worker_id: 'w10', pid: 10 }, { worker_id: 'w12', pid: 12 }); return new Promise(() => {}); } };
  const out = await withKillMany(async (t, opts) => { await opts.snapshot(); procs.delete(10); return verdicts.slice(0, 2).map((v) => ({ ...v })); },
    () => runCloseStages({ core, runId: 'r', levers: { memory_levers: { notes: true } }, dataDir: 'd', ce, late: () => {}, stages, reapSeam: seam }));
  assert.strictEqual(out.survivors, undefined);
  assert.deepStrictEqual(out.refused.map((r) => r.pid), [12]);
});
