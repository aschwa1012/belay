'use strict';
require('../helpers/tmp.cjs'); // scratch never lands in an indexed folder, and what this file makes is removed at exit
// orchestrator-background-hold.test.cjs — an orchestrator whose own background work is still running when its turn ends is not closed under it.
// The fake claude (tests/run/fakes/fake-claude.cjs, FAKE_BG_TASK) lists a background task in the turn and ends the turn before the task is done; with
// FAKE_BG_BLOCKS_EXIT it does not exit on a closed stdin while the task runs, as the real process does, so a close made too early shows as a kill.

const holdsDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'belay-bg-holds-'));
const HOLDS = require('node:path').join(holdsDir, 'holds.jsonl');
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_HOLDS_FILE = HOLDS; // read once, when orchestrator.cjs loads

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { endedCleanly } = require('../../src/cli/run-interactive.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const KEYS = ['BELAY_CLAUDE_EXE', 'FAKE_BG_TASK', 'FAKE_BG_TASK_MS', 'FAKE_BG_BLOCKS_EXIT'];

async function withFake(taskMs, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-bg-hold-'));
  const sb = { root, worktree: fwd(path.join(root, 'wt')), dataDir: fwd(path.join(root, '.belay')), orchestratorDir: fwd(path.join(root, 'orch')) };
  fs.mkdirSync(sb.worktree, { recursive: true }); fs.mkdirSync(sb.dataDir, { recursive: true });
  fs.writeFileSync(HOLDS, '');
  const keep = KEYS.map((k) => process.env[k]);
  Object.assign(process.env, { BELAY_CLAUDE_EXE: FAKE, FAKE_BG_TASK: '1', FAKE_BG_TASK_MS: String(taskMs), FAKE_BG_BLOCKS_EXIT: '1' });
  try { return await fn(sb); } finally {
    KEYS.forEach((k, i) => { if (keep[i] === undefined) delete process.env[k]; else process.env[k] = keep[i]; });
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* the suite's temp guard removes what is left */ }
  }
}
const start = (runId, sb, extra) => runOrchestrator({ core: createFakeCore({ runId }), runId, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
  worktree: sb.worktree, promptText: 'hello', orchestratorDir: sb.orchestratorDir, model: 'claude-sonnet-5', allowedTools: null,
  startupTimeoutMs: 15000, timeoutMs: 30000, mcpToolTimeoutMs: 600, pollMs: 50, closeGraceMs: 2000, ...extra,
} });
const holdRecords = () => fs.readFileSync(HOLDS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('background work running at the turn end holds the close; once it is done and its turn answered, the run closes and exits 0', { timeout: 60000 }, async () => {
  await withFake(1500, async (sb) => {
    const out = await start('run-bg-hold', sb, { closeGraceMs: 500 }); // shorter than the task: a close made too early is killed before the task ends
    assert.ok(holdRecords().some((h) => (h.live || []).includes('background:bgtask_1')), 'the close was held, naming the task');
    assert.strictEqual(out.orchestrator.killed_after_close, false, 'nothing was killed: stdin stayed open until the work ended');
    assert.strictEqual(out.orchestrator.exit_code, 0);
    assert.ok(endedCleanly('headless', out), out.ended_by);
  });
});

test('background work that never ends does not hold the run past its timeout', { timeout: 60000 }, async () => {
  await withFake(600000, async (sb) => {
    const out = await start('run-bg-bound', sb, { timeoutMs: 2500 });
    assert.strictEqual(out.ended_by, 'timeout');
    assert.ok(holdRecords().some((h) => (h.live || []).includes('background:bgtask_1')));
  });
});
