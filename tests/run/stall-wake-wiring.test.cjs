'use strict';
require('../helpers/tmp.cjs');
// stall-wake-wiring.test.cjs — the time check is only as good as what its two callers hand it: the worker rows. The interactive publisher
// (wake-pipe.cjs) gives it list.workers and its own clock; the headless loop (orchestrator.cjs) gives it its worker rows. Without them the check
// reads "workers unknown" and never wakes, so each path is driven here with a run that is plainly stalled.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const { waitFor, tick } = require('../helpers/wait.cjs');

const RUN = 'r1';
const fwd = (p) => String(p).split(path.sep).join('/');
const BORN = Date.now(); // the rows were written when the test began: the quiet span of a reminder counts from it
const task = (o) => ({ seq: 1, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: BORN, ...o });
const PLAN = { build: null, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const timer = () => { const h = { fire: () => {} }; h.seam = { setTimer: (fn) => { h.fire = fn; return { unref() {} }; }, clearTimer() {} }; return h; }; // the awake clock's own 1 s timer, fired by the test
// Moves the simulated clock once per publisher poll (`advance`) until `done()`: the step count bounds the run, so how slow the runner is never decides the result. The wall-clock guard
// only says something is wrong (a stalled publisher); the condition is checked once more after it.
async function stepUntil(pub, advance, done, { maxSteps = 400, guardMs = 120000 } = {}) {
  const end = Date.now() + guardMs; let seen = pub.stats().polls;
  for (let steps = 0; steps < maxSteps && Date.now() < end;) {
    if (done()) return true;
    const polls = pub.stats().polls;
    if (polls > seen) { seen = polls; advance(); steps += 1; } else await tick(10);
  }
  return done();
}

test('interactive: the publisher gives the stall check its worker rows and its clock: a planned task nobody holds wakes once after the threshold', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const clock = { skew: 0 }; const tm = timer();
  const now = () => Date.now() + clock.skew;
  const core = {
    worker: { list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, pid: process.pid, pid_alive: true }] }) },
    run: { get: async () => ({ run: { id: RUN } }) },
    task: { list: async () => ({ tasks: [task({ id: 't-open', policy: PLAN })] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, 'wire'), pollMs: 20, now, awakeTimer: tm.seam, deliveredFile: `${fwd(base)}/delivered.jsonl` });
  try {
    await pub.listening;
    const stalled = () => pub.receipt().filter((r) => r.event === 'stalled' && /^stall-time:/.test(r.worker_id));
    await waitFor(() => pub.stats().polls >= 12, { label: 'twelve polls' });
    assert.strictEqual(stalled().length, 0, 'before the threshold nothing');
    // The clock moves in 20 s steps, one a poll: a step of a minute or more between two polls is the host asleep, which the publisher's awake clock leaves out.
    assert.ok(await stepUntil(pub, () => { clock.skew += 20000; tm.fire(); }, () => stalled().length >= 1), `the stall wake after the threshold: ${JSON.stringify(pub.receipt())}`);
    const n = pub.stats().polls;
    await waitFor(() => pub.stats().polls >= n + 6, { label: 'six more polls' });
    assert.strictEqual(stalled().length, 1, 'once');
  } finally { await pub.stop(); cleanup(base); }
});

test('interactive: a 30-minute sleep is not quiet time: no stall wake at the wake-up, one once 120 awake seconds have passed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-s-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const clock = { skew: 0 }; const tm = timer();
  const now = () => Date.now() + clock.skew;
  const core = {
    worker: { list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, pid: process.pid, pid_alive: true }] }) },
    run: { get: async () => ({ run: { id: RUN } }) },
    task: { list: async () => ({ tasks: [task({ id: 't-open', policy: PLAN })] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, 'wire-s'), pollMs: 20, now, awakeTimer: tm.seam, deliveredFile: `${fwd(base)}/delivered.jsonl` });
  try {
    await pub.listening;
    const stalled = () => pub.receipt().filter((r) => r.event === 'stalled' && /^stall-time:/.test(r.worker_id));
    await waitFor(() => pub.stats().polls >= 12, { label: 'twelve polls' });
    clock.skew = 30 * 60000; tm.fire(); // the lid closes for half an hour; the timer's next firing sees the gap
    const n = pub.stats().polls;
    await waitFor(() => pub.stats().polls >= n + 6, { label: 'six polls after the wake-up' });
    assert.strictEqual(stalled().length, 0, 'the sleep is not quiet time: nothing at the wake-up');
    assert.ok(await stepUntil(pub, () => { clock.skew += 20000; tm.fire(); }, () => stalled().length >= 1), 'then the threshold of awake time passes and it wakes');
    assert.ok(clock.skew - 30 * 60000 >= 90000, `it took awake time, not the sleep: ${clock.skew - 30 * 60000} ms after the wake-up`);
  } finally { await pub.stop(); cleanup(base); }
});

test('interactive: passes a minute or more apart (a slow store, a long poll interval) are not a sleep: a real stall is still woken after the threshold', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-p-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const clock = { skew: 0 }; const tm = timer();
  const now = () => Date.now() + clock.skew;
  const core = {
    worker: { list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, pid: process.pid, pid_alive: true }] }) },
    run: { get: async () => ({ run: { id: RUN } }) },
    task: { list: async () => ({ tasks: [task({ id: 't-open', policy: PLAN })] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, 'wire-p'), pollMs: 20, now, awakeTimer: tm.seam, deliveredFile: `${fwd(base)}/delivered.jsonl` });
  try {
    await pub.listening;
    const stalled = () => pub.receipt().filter((r) => r.event === 'stalled' && /^stall-time:/.test(r.worker_id));
    await waitFor(() => pub.stats().polls >= 3, { label: 'three polls' });
    // Each pass is 62 s after the one before; the awake clock's own timer fires every second in between, as a real one does while a pass is slow.
    assert.ok(await stepUntil(pub, () => { for (let i = 0; i < 62; i += 1) { clock.skew += 1000; tm.fire(); } }, () => stalled().length >= 1),`a stall of minutes is woken: ${JSON.stringify(pub.receipt())}`);
  } finally { await pub.stop(); cleanup(base); }
});

test('interactive: a publisher stopped while its first pass awaits the store makes no awake timer after the stop', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-g-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  let release = null; const gate = new Promise((r) => { release = r; });
  let reading = false; let made = 0; let madeAfterStop = 0; let stopped = false;
  const core = {
    worker: { list: async () => ({ workers: [] }) },
    run: { get: async () => ({ run: { id: RUN } }) },
    task: { list: async () => { reading = true; await gate; return { tasks: [] }; } }, // the first pass waits here, before the stall watcher is made
    policy: { list: async () => ({ rows: [] }) },
  };
  const seam = { setTimer: () => { made += 1; if (stopped) madeAfterStop += 1; return { unref() {} }; }, clearTimer() {} };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, 'wire-g'), pollMs: 20, awakeTimer: seam });
  try {
    await pub.listening;
    await waitFor(() => reading, { label: 'the first pass waiting on the store' });
    await pub.stop(); stopped = true;
    release();
    await tick(200); // the released pass runs to its end: the stall watcher must not be made now
    assert.strictEqual(madeAfterStop, 0, 'no timer made after the stop');
  } finally { release(); await pub.stop(); cleanup(base); }
});

async function headlessStalled() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-h-'));
  const sb = { worktree: fwd(path.join(root, 'wt')), dataDir: fwd(path.join(root, '.belay')), orchestratorDir: fwd(path.join(root, 'orch')) };
  fs.mkdirSync(sb.worktree, { recursive: true }); fs.mkdirSync(sb.dataDir, { recursive: true });
  const core = createFakeCore();
  core.task = { ...(core.task || {}), list: async () => ({ tasks: [task({ id: 't-open', policy: PLAN })] }) };
  core.worker = { ...(core.worker || {}), list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, seq: 3, pid: process.pid, pid_alive: true }] }) };
  core.policy = { list: async () => ({ rows: [], last_seq: 0 }) };
  const saved = { exe: process.env.BELAY_CLAUDE_EXE, m: process.env.BELAY_TEST_MODE, k: process.env.BELAY_STALL_WAKE_MS };
  process.env.BELAY_CLAUDE_EXE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
  process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_STALL_WAKE_MS = '0';
  try {
    const out = await runOrchestrator({ core, runId: RUN, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
      worktree: sb.worktree, promptText: 'hello', orchestratorDir: sb.orchestratorDir, model: 'claude-sonnet-5', allowedTools: null, policy: true,
      startupTimeoutMs: 8000, timeoutMs: 60000, mcpToolTimeoutMs: 60000, pollMs: 50, closeGraceMs: 3000 } });
    return out;
  } finally {
    for (const [k, v] of [['BELAY_CLAUDE_EXE', saved.exe], ['BELAY_TEST_MODE', saved.m], ['BELAY_STALL_WAKE_MS', saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    cleanup(root);
  }
}

test('headless: the loop gives the stall check its worker rows, so a stalled planned run is woken by the time check before the idle close', async () => {
  const out = await headlessStalled();
  assert.ok(out.wakes.some((w) => w.event === 'stalled' && /nothing moving/.test(w.established_by)), JSON.stringify(out.wakes));
});

test('headless: the stall watcher keeps an awake clock on a 1 s timer of its own, and the run stops it when it ends', async () => {
  const made = new Set(); const cleared = new Set(); const realSet = global.setInterval; const realClear = global.clearInterval;
  global.setInterval = function (fn, ms, ...a) { const h = realSet.call(this, fn, ms, ...a); if (ms === 1000) made.add(h); return h; };
  global.clearInterval = function (h) { if (made.has(h)) cleared.add(h); return realClear.call(this, h); };
  try { await headlessStalled(); } finally { global.setInterval = realSet; global.clearInterval = realClear; }
  assert.ok(made.size >= 1, 'a 1 s timer was made for the awake clock');
  assert.strictEqual(cleared.size, made.size, 'and every one was cleared when the run ended');
});
