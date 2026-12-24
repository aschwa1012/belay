'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// orchestrator-failed-turn.test.cjs: a headless run that ends on a turn that failed on its own (a usage limit, an expired login) says so in
// Claude Code's words; a turn that ended well since clears it, and a turn a run pause cut is no failure. The real loop, the suite's fake core
// and the fake Claude.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const P = require('../../src/run/process.cjs');
const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createTurnError } = require('../../src/run/orchestrator-turn-error.cjs');
const { createParser } = require('../../src/run/parsers.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const RUN = 'run-failed-turn';
const LIMIT = 'You\'ve hit your "session" limit\nresets 3pm';

// `worker`: a worker row of the run, given whether the orchestrator's first turn has ended.
async function drive(env, worker = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-failed-turn-'));
  const sb = { worktree: fwd(path.join(root, 'wt')), dataDir: fwd(path.join(root, '.belay')), orchestratorDir: fwd(path.join(root, 'orch')) };
  fs.mkdirSync(sb.worktree, { recursive: true }); fs.mkdirSync(sb.dataDir, { recursive: true });
  const turnLog = fwd(path.join(root, 'turns.jsonl'));
  const core = createFakeCore();
  if (worker) core.worker = { ...core.worker, list: async () => {
    const ended = fs.existsSync(turnLog) && fs.readFileSync(turnLog, 'utf8').includes('turn_end');
    return { workers: [{ id: 'w1', run_id: RUN, state: 'running', pid: process.pid, pid_alive: true, ...worker(ended) }] };
  } };
  const vars = { BELAY_CLAUDE_EXE: fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs')), FAKE_TURN_LOG_FILE: turnLog, FAKE_ERROR_SUBTYPE: 'success', FAKE_ERROR_TEXT: LIMIT, ...env };
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  try {
    return await runOrchestrator({ core, runId: RUN, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
      worktree: sb.worktree, promptText: 'hello', orchestratorDir: sb.orchestratorDir, model: 'claude-sonnet-5', allowedTools: null,
      startupTimeoutMs: 8000, timeoutMs: 60000, mcpToolTimeoutMs: 6000, pollMs: 50, closeGraceMs: 3000,
    } });
  } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    cleanup(root);
  }
}

test('a run that closes on a failed turn names the failure on one line, and not as a good end', { timeout: 60000 }, async () => {
  const out = await drive({ FAKE_ERROR_TURNS: '1' });
  assert.ok(out.ended_by.startsWith("the orchestrator's last turn failed: \"You've hit your 'session' limit resets 3pm\""), out.ended_by);
  assert.ok(!/stdin closed/.test(out.ended_by));
  assert.strictEqual(out.ended_early, 'failed_turn');
});

test('a turn that ends well after a failed one clears it', { timeout: 60000 }, async () => {
  const out = await drive({ FAKE_ERROR_TURNS: '1' }, (ended) => (ended ? { turns: 1, seq: 3, mid_turn: 0 } : { turns: 0, seq: 2, mid_turn: 1 })); // its turn end wakes the orchestrator for a second turn
  assert.strictEqual(out.orchestrator.turns, 2);
  assert.match(out.ended_by, /stdin closed$/);
  assert.deepStrictEqual([out.failed_turn, out.ended_early], [null, null]);
});

// The worker stays mid-turn, so the loop never closes this run itself: only the exit ends it. The failed result is written once the exit was seen here.
test('an orchestrator that exits by itself is named by a failed turn whose result was still in the pipe', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-failed-exit-')), seen = path.join(dir, 'exit-seen');
  const spawnWorker = P.spawnWorker;
  P.spawnWorker = (o) => { const child = spawnWorker(o); child.once('exit', () => setImmediate(() => fs.writeFileSync(seen, ''))); return child; };
  let out;
  try { out = await drive({ FAKE_ERROR_TURNS: '1', FAKE_ERROR_EXIT: seen }, () => ({ turns: 0, seq: 2, mid_turn: 1 })); } finally { P.spawnWorker = spawnWorker; cleanup(dir); }
  assert.strictEqual(out.orchestrator.exit_code, 1);
  assert.match(out.ended_by, /last turn failed: "You've hit .*exited on its own/);
  assert.strictEqual(out.ended_early, 'exited');
});

test('a turn cut by a run pause does not count, also when its end comes after the resume; the next failure does', () => {
  const hold = { pauses: [], isPaused: () => hold.paused, paused: true };
  const t = createTurnError({ hold, nowMs: () => 0 });
  const failed = { is_error: true, subtype: 'error_during_execution', text: '' };
  t.onTurnEnd(failed, 1); // the pause is still waiting for it
  assert.strictEqual(t.record(), null);
  hold.pauses.push({ interrupt: { turn_was_running: true, turn_ended: false } }); hold.paused = false; // a second pause gave up waiting, and the run resumed
  t.onTurnEnd(failed, 2);
  assert.strictEqual(t.record(), null);
  const parsed = createParser('claude-code').pushChunk(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API Error: 529'] })}\n`).events.find((e) => e.kind === 'turn_end');
  t.onTurnEnd(parsed, 3);
  assert.strictEqual(t.record().text, 'API Error: 529', 'a message that is only in the result\'s errors is read');
});
