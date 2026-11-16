'use strict';
// The reap after a cut names a survivor by the identity the kill checks (pid, creation time, image), never by a bare pid.
// Everything is a seam: no real process, no real kill, no sleep, no clock.
require('../helpers/tmp.cjs');
const test = require('node:test');
const assert = require('node:assert');
const { runCloseStages } = require('../../src/cli/run-close-stages.cjs');
const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');

const T = (pid, created, image = 'node.exe') => ({ pid, created, image: [image] });
// A fake world: `procs` is the live pid table (pid -> { created, image }); the killer removes what it is told to.
function world({ procs, targets, kills = [], waitTicks = 0 }) {
  let clock = 0, ticks = 0;
  const alive = (p) => procs.has(p);
  const seam = {
    cutoff: () => new Promise(() => {}), alive, now: () => clock, sleep: async (ms) => { clock += ms; if (++ticks >= waitTicks) for (const f of world.onWait || []) f(); },
    snapshot: async () => new Map([...procs].map(([pid, e]) => [pid, { pid, ...e }])),
    targets: async () => targets,
  };
  const killPid = async (core, recs) => { for (const r of recs) { kills.push(r.pid); const e = procs.get(r.pid); const t = targets.find((x) => x.pid === r.pid); if (e && t && e.created === t.created) procs.delete(r.pid); } };
  return { seam, killPid, kills };
}
async function run(w, pids) {
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT };
  const stages = { closeStages: (x) => { x.sink.pids.push(...pids.map((pid) => ({ worker_id: `w-${pid}`, pid }))); return new Promise(() => {}); } };
  return runCloseStages({ core: {}, runId: 'r', levers: { memory_levers: { notes: true } }, dataDir: 'd', ce, late: () => {}, stages, killPid: w.killPid, reapSeam: w.seam });
}

test('a recorded pid reused by a foreign process is refused with why, not named a survivor', async () => {
  const procs = new Map([[500, { created: 999, image: 'chrome.exe' }]]);
  const w = world({ procs, targets: [T(500, 111)] });
  const out = await run(w, [500]);
  assert.strictEqual(out.survivors, undefined, 'no survivors');
  assert.strictEqual(out.refused.length, 1);
  assert.strictEqual(out.refused[0].pid, 500);
  assert.strictEqual(out.refused[0].kind, 'mismatch');
  assert.match(out.refused[0].detail, /different process holds the pid/);
  assert.ok(procs.has(500), 'the foreign process was not touched by the test world');
});

test('a recorded process that survives its kill is named with its identity', async () => {
  const procs = new Map([[501, { created: 222, image: 'node.exe' }]]);
  const targets = [T(501, 222)];
  const w = { ...world({ procs, targets }), killPid: async () => {} }; // resists
  const out = await run(w, [501]);
  assert.deepStrictEqual(out.survivors, [501]);
  assert.deepStrictEqual(out.survivor_identities, [{ pid: 501, created: 222, image: 'node.exe' }]);
  assert.strictEqual(out.refused, undefined);
});

test('a process that exits during the wait is not named', async () => {
  const procs = new Map([[502, { created: 333, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(502, 333)], waitTicks: 3 });
  w.killPid = async () => {}; // the kill signals, the exit comes later
  world.onWait = [() => procs.delete(502)];
  try { assert.deepStrictEqual(await run(w, [502]), { cut: true }); } finally { world.onWait = []; }
});

test('a reused pid is refused even when the identity snapshot answers only after the wait budget has run out', async () => {
  const procs = new Map([[503, { created: 999, image: 'chrome.exe' }]]);
  const w = world({ procs, targets: [T(503, 444)], waitTicks: 60 }); // 60 naps of 25 ms are the 1500 ms budget
  const base = w.seam.snapshot;
  let release; const held = new Promise((r) => { release = r; });
  w.seam.snapshot = async () => { await held; return base(); }; // the snapshot lands only once the wait is over
  world.onWait = [() => release()];
  w.killPid = async () => {};
  try {
    const out = await run(w, [503]);
    assert.strictEqual(out.survivors, undefined, 'a slow snapshot does not turn a foreign pid into a survivor');
    assert.strictEqual(out.refused[0].pid, 503);
    assert.strictEqual(out.refused[0].kind, 'mismatch');
  } finally { world.onWait = []; }
});

test('a snapshot that never answers settles nothing: the recorded child stays a survivor and the reap ends at the bound', async () => {
  const procs = new Map([[505, { created: 5, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(505, 5)], waitTicks: 1 });
  w.seam.snapshot = () => new Promise(() => {});
  w.seam.cutoff = () => new Promise((r) => setImmediate(r)); // the bounds fire
  w.killPid = async () => {};
  const out = await run(w, [505]);
  assert.deepStrictEqual(out.survivors, [505]);
  assert.strictEqual(out.refused, undefined);
});

test('a pid freed by the kill and taken by another process during the wait is refused, not named', async () => {
  const procs = new Map([[503, { created: 444, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(503, 444)], waitTicks: 2 });
  w.killPid = async () => {};
  world.onWait = [() => procs.set(503, { created: 555, image: 'other.exe' })];
  try {
    const out = await run(w, [503]);
    assert.strictEqual(out.survivors, undefined);
    assert.strictEqual(out.refused[0].pid, 503);
    assert.strictEqual(out.survivor_identities, undefined);
  } finally { world.onWait = []; }
});

// A real console cut: leftMs(END_RESERVE 600) is 0, so the identity answer has no time of its own. What settles a pid is the KILL's verdict for it
// (the snapshot killMany judged by), which the reap reads from the killer's return value; nothing else is started.
function cutRun(w, pids) {
  const ce = { hupSeen: () => true, bound: async () => TIMED_OUT, leftMs: (reserve = 0) => Math.max(0, 1000 - reserve - 600) }; // 400 at the 200 shutdown reserve, 0 at 600
  const stages = { closeStages: (x) => { x.sink.pids.push(...pids.map((pid) => ({ worker_id: `w-${pid}`, pid }))); return new Promise(() => {}); } };
  return runCloseStages({ core: {}, runId: 'r', levers: { memory_levers: { notes: true } }, dataDir: 'd', ce, late: () => {}, stages, killPid: w.killPid, reapSeam: w.seam });
}
const refusedMismatch = (pid, found) => ({ pid, killed: false, refused: 'identity', kind: 'mismatch', detail: `pid ${pid} was created at ${found}, expected 111 (a different process holds the pid)`, found_created: found });

test('at a real cut a reused pid the kill refused is refused in the result, however slow a fresh snapshot is', async () => {
  const procs = new Map([[600, { created: 999, image: 'chrome.exe' }]]);
  const w = world({ procs, targets: [T(600, 111)] });
  w.seam.snapshot = () => new Promise(() => {}); w.seam.cutoff = () => new Promise((r) => setImmediate(r));
  w.killPid = async () => [refusedMismatch(600, 999)];
  const out = await cutRun(w, [600]);
  assert.strictEqual(out.survivors, undefined);
  assert.strictEqual(out.refused[0].pid, 600);
  assert.strictEqual(out.refused[0].kind, 'mismatch');
});

test('at a real cut a batch with a killed pid and a reused pid: the reused one is refused at once, no survivor, no wait', async () => {
  // The console snapshot goes stale at the first signal (ce.snapshot drops it), so only the kill's own verdict is usable.
  const procs = new Map([[10, { created: 1, image: 'node.exe' }], [12, { created: 999, image: 'chrome.exe' }]]);
  const w = world({ procs, targets: [T(10, 1), T(12, 111)] });
  let fakeClock = 0; w.seam.now = () => fakeClock; w.seam.sleep = async (ms) => { fakeClock += ms; };
  w.seam.snapshot = () => new Promise(() => {}); w.seam.cutoff = () => new Promise((r) => setImmediate(r));
  w.killPid = async (c, recs) => { procs.delete(10); return [{ pid: 10, killed: true, identity: { via: 'created' } }, refusedMismatch(12, 999)]; };
  const out = await cutRun(w, [10, 12]);
  assert.strictEqual(out.survivors, undefined);
  assert.deepStrictEqual(out.refused.map((r) => r.pid), [12]);
  assert.ok(fakeClock < 100, `the reap waited ${fakeClock} ms for a pid the kill had already refused`);
});

test('a refusal that only says "absent" or finds an older process is not proof: the pid stays a survivor, flagged unconfirmed', async () => {
  const procs = new Map([[603, { created: 5, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(603, 5)] });
  w.seam.snapshot = () => new Promise(() => {}); w.seam.cutoff = () => new Promise((r) => setImmediate(r));
  w.killPid = async () => [{ pid: 603, killed: false, refused: 'identity', kind: 'absent', detail: 'pid 603 is not in the process snapshot' }];
  const out = await cutRun(w, [603]);
  assert.deepStrictEqual(out.survivors, [603]);
  assert.deepStrictEqual(out.unconfirmed, [603]);
  assert.strictEqual(out.refused, undefined);
});

test('at a real cut a real survivor of ours is named with its identity', async () => {
  const procs = new Map([[601, { created: 5, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(601, 5)] });
  w.killPid = async () => [{ pid: 601, killed: true, identity: { via: 'created' } }];
  const out = await cutRun(w, [601]);
  assert.deepStrictEqual(out.survivors, [601]);
  assert.deepStrictEqual(out.survivor_identities, [{ pid: 601, created: 5, image: 'node.exe' }]);
  assert.strictEqual(out.unconfirmed, undefined);
});

test('an identity that cannot be answered in time stays a survivor, flagged unconfirmed', async () => {
  const procs = new Map([[602, { created: 5, image: 'node.exe' }]]);
  const w = world({ procs, targets: [T(602, 5)] });
  w.seam.snapshot = () => new Promise(() => {});
  w.seam.cutoff = () => new Promise((r) => setImmediate(r));
  w.killPid = async () => {};
  const out = await cutRun(w, [602]);
  assert.deepStrictEqual(out.survivors, [602]);
  assert.deepStrictEqual(out.unconfirmed, [602]);
});

test('a pid whose identity cannot be settled stays a survivor, as the kill treats it', async () => {
  const procs = new Map([[504, { created: 1, image: 'node.exe' }]]);
  const w = { ...world({ procs, targets: [{ pid: 504, created: null, image: [] }] }), killPid: async () => {} };
  const out = await run(w, [504]);
  assert.deepStrictEqual(out.survivors, [504]);
  assert.strictEqual(out.survivor_identities, undefined);
});

test('the formerly flaky mix (one killed, one resisting, one reused) is the same 20 times, with no real timing', async () => {
  for (let i = 0; i < 20; i++) {
    const procs = new Map([[10, { created: 1, image: 'node.exe' }], [11, { created: 2, image: 'node.exe' }], [12, { created: 77, image: 'x.exe' }]]);
    const targets = [T(10, 1), T(11, 2), T(12, 3)];
    const w = world({ procs, targets });
    const kill = w.killPid;
    w.killPid = async (c, recs) => kill(c, recs.filter((r) => r.pid !== 11)); // 11 resists
    const out = await run(w, [10, 11, 12]);
    assert.deepStrictEqual(out.survivors, [11], `round ${i}`);
    assert.deepStrictEqual(out.refused.map((r) => r.pid), [12]);
  }
});
