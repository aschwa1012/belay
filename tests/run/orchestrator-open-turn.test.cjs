'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// orchestrator-open-turn.test.cjs: a turn that a wake opens is not idle. The turn's `init` came back with the orchestrator still reading
// as idle until its first text or tool call, so while the model thought (or the API retried) the wake's pending write aged out, the idle
// close fired inside the open turn, and the run was closed (and the orchestrator killed) over a live turn with a false `ended_by`.
// The real runOrchestrator, the suite's fake core and the fake Claude as the orchestrator. The fake answers every message with an init
// at once, then heartbeats, then its text and result FAKE_ANSWER_DELAY_MS later: the open turn of a model that is thinking. One worker
// row's turns go 0 -> 1 once the orchestrator's first turn has ended (read from the fake's own turn log, an event, not a clock), so one
// wake is written to the idle orchestrator. mcp_tool_timeout_ms is shrunk (default 120 000) so the write's age expiry falls inside the turn.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const RUN = 'run-open-turn';
const NORMAL = 'orchestrator ended a turn with no worker mid-turn; stdin closed';

async function drive({ delayMs, graceMs = 3000, mcpToolTimeoutMs = 400, timeoutMs = 60000, workerAdvances = true, silentAfterMs = undefined, env = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-open-turn-'));
  const sb = { worktree: fwd(path.join(root, 'wt')), dataDir: fwd(path.join(root, '.belay')), orchestratorDir: fwd(path.join(root, 'orch')) };
  fs.mkdirSync(sb.worktree, { recursive: true }); fs.mkdirSync(sb.dataDir, { recursive: true });
  const turnLog = fwd(path.join(root, 'turns.jsonl'));
  const log = () => (fs.existsSync(turnLog) ? fs.readFileSync(turnLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const core = createFakeCore();
  core.worker = { ...core.worker, list: async () => {
    const ended = workerAdvances ? log().filter((e) => e.kind === 'turn_end').length : 0;
    return { workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: ended >= 1 ? 1 : 0, seq: ended >= 1 ? 3 : 2, pid: process.pid, pid_alive: true, mid_turn: 0 }] };
  } };
  const vars = { BELAY_CLAUDE_EXE: FAKE, FAKE_ANSWER_DELAY_MS: String(delayMs), FAKE_HEARTBEAT_MS: '100', FAKE_TURN_LOG_FILE: turnLog, ...env };
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  const t0 = Date.now();
  try {
    const out = await runOrchestrator({ core, runId: RUN, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
      worktree: sb.worktree, promptText: 'hello', orchestratorDir: sb.orchestratorDir, model: 'claude-sonnet-5', allowedTools: null,
      startupTimeoutMs: 8000, timeoutMs, mcpToolTimeoutMs, silentAfterMs, pollMs: 50, closeGraceMs: graceMs,
    } });
    const ends = log().filter((e) => e.kind === 'turn_end');
    return { out, settledMs: Date.now() - t0, ends, o: out.orchestrator || {} };
  } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    cleanup(root);
  }
}

test('a wake opens turn 2 and the answer comes after the wake\'s write would have expired: the run ends after turn 2\'s end, by the normal rule, nothing killed', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 2500 });
  assert.strictEqual(r.ends.length, 2, `turn 2 never ended: ${JSON.stringify(r.out.ended_by)}`);
  assert.strictEqual(r.o.turns, 2);
  assert.strictEqual(r.o.killed_after_close, false);
  assert.strictEqual(r.out.ended_by, NORMAL);
  assert.ok(r.out.wakes.length >= 1 && r.out.wakes.every((w) => w.answered_at_ms != null && !w.expired), 'the wake was answered by turn 2, not given up on by age');
  assert.strictEqual(r.out.stall && r.out.stall.closed_open, null);
});

test('control: a quick turn 2 (the write has not expired) ends the same way', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 800, mcpToolTimeoutMs: 6000 });
  assert.deepStrictEqual([r.ends.length, r.o.turns, r.o.killed_after_close, r.out.ended_by], [2, 2, false, NORMAL]);
  assert.strictEqual(r.out.wakes_expired.length, 0);
});

test('turn 1 is unchanged: with no wake the run closes after its first turn by the normal rule', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 300, workerAdvances: false });
  assert.deepStrictEqual([r.ends.length, r.o.turns, r.o.killed_after_close, r.out.ended_by], [1, 1, false, NORMAL]);
});

test('an extra init (a turn the substrate opened by itself) opens a turn too, and its end releases the close: no hang, no early close', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 200, mcpToolTimeoutMs: 6000, timeoutMs: 40000, env: { FAKE_EXTRA_INIT: '1', FAKE_EXTRA_INIT_DELAY_MS: '300' } });
  assert.strictEqual(r.out.ended_by, NORMAL, JSON.stringify(r.out.ended_by));
  assert.strictEqual(r.o.killed_after_close, false);
  assert.ok(r.o.turns >= 2 && r.ends.length >= 2, `turns ${r.o.turns}, ends ${r.ends.length}`);
  assert.ok(r.settledMs < 30000, `the run closed in ${r.settledMs} ms`);
});

test('an open turn whose stream keeps moving holds the run past silent_after_ms: the run\'s timeout ends it, and the orchestrator that ignores the close is killed', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 600000, graceMs: 800, mcpToolTimeoutMs: 400, timeoutMs: 4000, silentAfterMs: 1500, env: { FAKE_IGNORE_STDIN_END: '1', FAKE_ANSWER_DELAY_FROM_MSG: '2' } });
  assert.notStrictEqual(r.out.ended_by, NORMAL, 'a live turn is not an idle close');
  assert.match(String(r.out.ended_by), /timeout/i);
  assert.ok(r.settledMs < 30000, `bounded: ${r.settledMs} ms`);
  assert.strictEqual(r.o.killed_after_close, true, 'the orchestrator that ignored the close was killed after the grace');
  assert.strictEqual(r.ends.length, 1, 'turn 2 never ended');
});

test('an open turn that streams nothing for silent_after_ms no longer holds the run: the silence ends it, named, well before the timeout', { timeout: 60000 }, async () => {
  const r = await drive({ delayMs: 600000, graceMs: 800, mcpToolTimeoutMs: 400, timeoutMs: 40000, silentAfterMs: 2000, env: { FAKE_HEARTBEAT_MS: '0', FAKE_IGNORE_STDIN_END: '1', FAKE_ANSWER_DELAY_FROM_MSG: '2' } });
  assert.match(String(r.out.ended_by), /went silent/, String(r.out.ended_by));
  assert.ok(r.settledMs < 30000, `ended by the silence, not the 40 s timeout: ${r.settledMs} ms`);
  assert.strictEqual(r.ends.length, 1, 'turn 2 never ended');
});
