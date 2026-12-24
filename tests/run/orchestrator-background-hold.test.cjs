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
const { openCore } = require('../../src/core/index.cjs');
const { releaseCore } = require('../cli/stop-helpers.cjs');
const { createOrchestratorBg } = require('../../src/run/orchestrator-bg.cjs');
const { createParser } = require('../../src/run/parsers.cjs');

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
const CLI = fwd(path.join(__dirname, '..', '..', 'src', 'cli', 'belay.cjs'));
// Asynchronous: this process owns the store the command reads, so it must be free to answer.
const cli = (...args) => new Promise((res, rej) => require('node:child_process').execFile(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true }, (e, out, err) => (e ? rej(new Error(`${e.message}\n${err}`)) : res(out))));
const start = (runId, sb, { core = createFakeCore({ runId }), ...extra }) => runOrchestrator({ core, runId, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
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

test('while only background work holds the run, belay status says what, since when and until when; a paused or ended run does not say it', { timeout: 60000 }, async () => {
  await withFake(1500, async (sb) => {
    const core = await openCore({ dataDir: sb.dataDir, caller: { role: 'operator', run_id: 'run-bg-status', pid: process.pid } });
    const status = async () => JSON.parse(await cli('status', 'run-bg-status', '--data', sb.dataDir, '--json')).run;
    try {
      await core.run.attach({ adapter_pid: process.pid });
      const writes = []; let text = ''; // what the run wrote, and what a second process read while it was held
      const spy = { ...core, run: { ...core.run, setBackgroundHold: async (a) => {
        const row = await core.run.setBackgroundHold(a);
        writes.push(a.hold);
        if (a.hold) text = await cli('status', 'run-bg-status', '--data', sb.dataDir);
        return row;
      } } };
      await start('run-bg-status', sb, { core: spy, timeoutMs: 0 });
      assert.deepStrictEqual(writes.map((h) => h !== null), [true, false], 'written once when the hold began and once when it ended');
      const hold = writes[0];
      assert.strictEqual(hold.until - hold.tasks[0].started_at, 30 * 60 * 1000);
      assert.ok(text.includes('background work (sleep 20 && echo slept > marker.txt)'), text);
      assert.ok(text.includes(new Date(hold.since).toISOString()) && text.includes(new Date(hold.until).toISOString()), text);
      assert.strictEqual((await status()).background_hold, undefined, 'the hold ended with the work');

      const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
      const row = await core.run.setBackgroundHold({ hold: { ...hold, tasks: [{ task_id: 'b1', description: `${'x'.repeat(50)} GITHUB_TOKEN=${secret} npm start` }] } });
      assert.ok(!JSON.stringify(row).includes('ghp_A1'), 'a token is redacted before the text is cut');
      await core.run.setPaused({ paused: true });
      assert.strictEqual((await status()).background_hold, undefined, 'a paused run waits for its resume, not for the work');
      await core.run.setPaused({ paused: false });
      assert.ok((await status()).background_hold);
      assert.strictEqual((await core.run.end({ exit_reason: 'done' })).background_hold, null);
    } finally { await releaseCore(core); }
  });
});

test('a command moved to the background mid-way is named from the stream list that first shows it', () => {
  const bg = createOrchestratorBg();
  const line = JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Run the suite' }] });
  for (const ev of createParser('claude-code').pushLine(line)) bg.note(ev);
  assert.strictEqual(bg.holding()[0].description, 'Run the suite');
});

test('background work that never ends does not hold the run past its timeout', { timeout: 60000 }, async () => {
  await withFake(600000, async (sb) => {
    const core = createFakeCore({ runId: 'run-bg-bound' });
    const written = []; // the write of the hold outlasts the timeout, so the end arrives while it is under way
    core.run.setBackgroundHold = async ({ hold }) => { if (hold) await new Promise((r) => setTimeout(r, 3000)); written.push(hold !== null); };
    const out = await start('run-bg-bound', sb, { core, timeoutMs: 2500 });
    assert.strictEqual(out.ended_by, 'timeout');
    assert.deepStrictEqual(written, [true, false], 'the row no longer says it waits when the loop hands back');
    assert.ok(holdRecords().some((h) => (h.live || []).includes('background:bgtask_1')));
  });
});
