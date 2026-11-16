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

const RUN = 'r1';
const fwd = (p) => String(p).split(path.sep).join('/');
const BORN = Date.now(); // the rows were written when the test began: the quiet span of a reminder counts from it
const task = (o) => ({ seq: 1, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: BORN, ...o });
const PLAN = { build: null, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };

test('interactive: the publisher gives the stall check its worker rows and its clock: a planned task nobody holds wakes once after the threshold', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-wire-'));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const core = {
    worker: { list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, pid: process.pid, pid_alive: true }] }) },
    run: { get: async () => ({ run: { id: RUN } }) },
    task: { list: async () => ({ tasks: [task({ id: 't-open', policy: PLAN })] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, 'wire'), pollMs: 20, now, deliveredFile: `${fwd(base)}/delivered.jsonl` });
  try {
    await pub.listening;
    const stalled = () => pub.receipt().filter((r) => r.event === 'stalled' && /^stall-time:/.test(r.worker_id));
    assert.ok(await until(() => pub.stats().polls >= 12), 'it polled');
    assert.strictEqual(stalled().length, 0, 'before the threshold nothing');
    clock.skew = 130000;
    assert.ok(await until(() => stalled().length >= 1), `the stall wake after the threshold: ${JSON.stringify(pub.receipt())}`);
    const n = pub.stats().polls;
    assert.ok(await until(() => pub.stats().polls >= n + 6));
    assert.strictEqual(stalled().length, 1, 'once');
  } finally { await pub.stop(); cleanup(base); }
});

test('headless: the loop gives the stall check its worker rows, so a stalled planned run is woken by the time check before the idle close', async () => {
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
    assert.ok(out.wakes.some((w) => w.event === 'stalled' && /nothing moving/.test(w.established_by)), JSON.stringify(out.wakes));
  } finally {
    for (const [k, v] of [['BELAY_CLAUDE_EXE', saved.exe], ['BELAY_TEST_MODE', saved.m], ['BELAY_STALL_WAKE_MS', saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    cleanup(root);
  }
});
