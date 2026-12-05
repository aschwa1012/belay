'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1'; // a run here has no model to warm
// run-turn-error.test.cjs — a worker turn that ends in an error, from the result line to the orchestrator's wake. The built CLI is driven as
// a subprocess with tests/run/fakes/fake-claude.cjs as the orchestrator; a real RunManager in this process stands in for the orchestrator's
// adapter and spawns one worker whose first answer ends in an error result (FAKE_ERROR_TURNS=1). Asserted: the worker row in the real
// store, the status the owner reports, the wake's recorded bytes, and the text the orchestrator received (the fake echoes its stdin).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { createRunManager } = require('../../src/run/index.cjs');
const { wakeText } = require('../../src/run/wake.cjs');
const { cleanupRun } = require('./run-teardown.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;
const fwd = (p) => String(p).split(path.sep).join('/');

function cleanup(dir) {
  for (let i = 0; i < 5; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { process.emitWarning(`sandbox left behind at ${dir}: ${e.code || e.message}`); }
}
function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
    const timer = setTimeout(() => resolve(null), timeoutMs);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('run: a worker turn that ends in an error wakes the orchestrator as an error, and the store and status say it', { timeout: 180000 }, async () => {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-turnerr-')));
  const dataDir = `${dir}/.belay`;
  const wt = `${dir}/wt`; fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(`${dir}/w1-wt`, { recursive: true });
  fs.writeFileSync(`${dir}/prompt.txt`, 'line one of the prompt\n');
  const runId = `run-te-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const orchestratorDir = `${dir}/orch`;
  const specPath = `${dir}/spec.json`;
  fs.writeFileSync(specPath, JSON.stringify({ worktree: wt, prompt_file: `${dir}/prompt.txt`, run_id: runId, orchestrator_dir: orchestratorDir, startup_timeout_ms: 20000, on_embedder_failure: 'continue', poll_ms: 300 }));
  // The orchestrator's own answer is held by a gate file until the test has seen the wake arrive in its receive log, so the wake is written
  // while it is mid-turn and no clock decides the order. The knobs go to the CLI's environment only: the worker's fake is spawned from this process.
  const gate = `${dir}/orch.gate`; const recv = `${dir}/orch-recv.jsonl`;
  const proc = spawn(process.execPath, [CLI, 'run', specPath, '--data', dataDir, '--json'], { cwd: ROOT, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_ANSWER_GATE_FILE: gate, FAKE_RECV_FILE: recv }, windowsHide: true });
  let stdout = ''; proc.stdout.on('data', (d) => { stdout += d; });
  let stderr = ''; proc.stderr.on('data', (d) => { stderr += d; });
  const runCliProc = { proc, get stdout() { return stdout; }, get stderr() { return stderr; } };
  let core = null; let m = null; const spawnedPids = [];
  try {
    core = await require('../helpers/bound-orchestrator.cjs').connectBoundOrchestrator(dataDir, runId, { waitMs: 60000 });
    m = createRunManager({ core, dataDir, runId, paths: { claudeExe: FAKE_CLAUDE, userSettings: USER_SETTINGS } });
    process.env.FAKE_ERROR_TURNS = '1'; // the worker's own first answer; the orchestrator fake was started without it
    let row;
    try { row = await m.spawn({ substrate: 'claude-code', worktree: `${dir}/w1-wt`, prompt: 'hello', worker_id: 'w1' }); } finally { delete process.env.FAKE_ERROR_TURNS; }
    spawnedPids.push({ pid: row.pid, created: row.pid_created });

    const { waitFor } = require('../helpers/wait.cjs');
    const stored = await waitFor(async () => { const r = await core.worker.get({ worker_id: 'w1' }); return r.turn_error ? r : null; }, { deadlineMs: 60000, label: 'the worker row to carry turn_error' });
    assert.deepStrictEqual(stored.turn_error, { turn: 1, subtype: 'error_during_execution' });
    const shown = (await core.status.get({})).workers.find((x) => x.id === 'w1');
    assert.deepStrictEqual(shown.turn_error, { turn: 1, subtype: 'error_during_execution' }, 'status shows it');

    await waitFor(() => fs.existsSync(recv) && fs.readFileSync(recv, 'utf8').split('\n').some((l) => l.includes('ended turn 1 in an error')), { deadlineMs: 60000, label: 'the error wake in the orchestrator\'s receive log' });
    fs.writeFileSync(gate, 'go'); // the orchestrator's held turn may end now; the run then closes
    const exited = await waitForExit(proc, 120000);
    assert.ok(exited, 'the CLI did not exit in time');
    assert.strictEqual(exited.code, 0, `stdout: ${stdout}, stderr: ${stderr}`);
    const receipt = JSON.parse(stdout);

    assert.strictEqual(receipt.wakes.length, 1, JSON.stringify(receipt.wakes));
    const w = receipt.wakes[0];
    assert.deepStrictEqual([w.worker_id, w.event, w.turn], ['w1', 'turn_end', 1], 'the kind stays turn_end');
    const text = 'belay: worker w1 ended turn 1 in an error (error_during_execution).';
    assert.strictEqual(wakeText({ worker_id: 'w1', event: 'turn_end', turn: 1, turn_error: { turn: 1, subtype: 'error_during_execution' } }), text);
    assert.strictEqual(w.bytes, Buffer.byteLength(text, 'utf8'));
    const streamText = fs.readFileSync(`${orchestratorDir}/stream.jsonl`, 'utf8');
    assert.ok(streamText.includes(text), 'the orchestrator received the error wake');
    assert.ok(!streamText.includes('worker w1 finished turn 1'), 'and not the plain one');
  } finally {
    try { fs.writeFileSync(gate, 'go'); } catch { /* the sandbox may already be gone */ } // a failed assert must not leave the held turn, and the run, hanging
    await cleanupRun({ m, core, cliProc: runCliProc, spawnedPids, dir, runId, cleanup });
  }
});
