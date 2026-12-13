'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// end-waits-for-git.test.cjs: a run that ends on its own lets a git call of belay's that is still running finish before the orchestrator's
// stdin is closed; a stop the user asks for during that wait ends it at once. The real runOrchestrator with the fake Claude as the
// orchestrator, and a real git call (an alias that blocks until the test releases it) started through src/core/git.cjs in this process,
// which stands for the store owner. The fake ignores the stdin close and writes a file when it comes, so the test waits on the close
// itself; the wait is seen as the run's own end reason (the stop hook's endedBy), an event, never a stretch of time.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const G = require('../../src/core/git.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const HOLD = fwd(path.join(__dirname, 'fakes', 'helper-hold-git.cjs'));
const RUN = 'run-end-waits';
const until = async (fn, ms = 30000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out waiting for an event'); await new Promise((r) => setTimeout(r, 10)); } };

// The run ends on its own (an idle close) with a git call in flight. `stop`: the user stops it once belay is waiting.
async function drive({ stop }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-end-git-'));
  const f = (n) => fwd(path.join(root, n));
  fs.mkdirSync(f('wt'), { recursive: true }); fs.mkdirSync(f('.belay'), { recursive: true });
  const core = createFakeCore();
  core.worker = { ...core.worker, list: async () => ({ workers: [] }) };
  const vars = { BELAY_CLAUDE_EXE: FAKE, FAKE_IGNORE_STDIN_END: '1', FAKE_STDIN_END_FILE: f('stdin-end'), FAKE_HEARTBEAT_MS: '100', FAKE_ANSWER_DELAY_MS: '100' };
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  let hook = null;
  const git = G.run(root, ['-c', `alias.hold=!"${fwd(process.execPath)}" "${HOLD}" "${f('started')}" "${f('release')}"`, 'hold']); // a real git, blocked on a file
  try {
    await until(() => fs.existsSync(f('started')));
    const run = runOrchestrator({ core, runId: RUN, dataDir: f('.belay'), onAttached: async () => ({ ok: true }), stopControl: { attach: (h) => { hook = h; } }, spec: {
      worktree: f('wt'), promptText: 'hello', orchestratorDir: f('orch'), model: 'claude-sonnet-5', allowedTools: null,
      startupTimeoutMs: 8000, timeoutMs: 60000, mcpToolTimeoutMs: 6000, pollMs: 50, closeGraceMs: 800,
    } });
    await until(() => hook && /waiting for a git call/.test(String(hook.endedBy()))); // belay has decided to close and is waiting
    const closedWhileWaiting = fs.existsSync(f('stdin-end'));
    if (stop) { void hook.stop('stopped by the test'); await until(() => fs.existsSync(f('stdin-end'))); } // the git call is still held
    const closedBeforeRelease = fs.existsSync(f('stdin-end'));
    fs.writeFileSync(f('release'), '1');
    await git;
    const out = await run;
    return { out, closedWhileWaiting, closedBeforeRelease };
  } finally {
    fs.writeFileSync(f('release'), '1');
    await git.catch(() => {});
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    cleanup(root);
  }
}

test('a run that closes on its own waits for the git call in flight, and the end reason says so', { timeout: 90000 }, async () => {
  const r = await drive({ stop: false });
  assert.strictEqual(r.closedWhileWaiting, false, 'stdin was closed while belay\'s git call was still running');
  assert.match(String(r.out.ended_by), /stdin closed; waited \d+ ms for a git call to finish \(git hold\)/);
});

test('a stop the user asks for during the wait ends it at once, and the end reason names the stop', { timeout: 90000 }, async () => {
  const r = await drive({ stop: true });
  assert.strictEqual(r.closedBeforeRelease, true);
  assert.match(String(r.out.ended_by), /the wait for a git call was cut: stopped by the test/);
});
