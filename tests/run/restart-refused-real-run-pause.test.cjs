'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1'; // a run here has no model to warm
// restart-refused-real-run-pause.test.cjs - a restart whose relaunch meets a RUN pause is refused (E_PAUSED, pause_scope 'run'), the worker's
// row is left dead (not parked), and the death wake is held while the run is paused and delivered once after the run resume. The other
// suites reach the refusal by setting the held pause or the run row by hand; here the pause is the real one: `belay pause <run>` against a real
// `belay run` subprocess (headless, so its owner gates a paused run), which writes the run row paused and then reaches each live worker. The
// subprocess's orchestrator is the fake executable; this process is the run's worker adapter, with a real run manager over a real core.
// The window is placed without timing: the run manager's write of the old life's `stopped` row (the old process is already gone by then) is
// held open by the test, the pause runs to its receipt, and only then is the write released, so the relaunch's last pre-launch check meets
// a run that is already paused. The waits are on rows, files and receipts, each bounded. What is proved about the wake: nothing about the
// death reaches the orchestrator before the resume, and it reaches it exactly once, after the resume line. Whether the run's poll held it
// or found it only after the resume is not told apart here (nothing in the run shows a held wake before the resume).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const {
  ROOT, CLI, sandbox, cleanup, waitUntil, waitForFileLine, waitForExit, makeSpec, runCli, connectOrchestratorCore, currentRunRow, releaseCore,
} = require('../cli/stop-helpers.cjs');
const { createRunManager, createWorkerControl } = require('../../src/run/index.cjs');
const P = require('../../src/run/process.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;
const SLOW = 60000;

function cliAsync(args, dataDir) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [CLI, ...args, '--data', dataDir, '--json'], { cwd: ROOT, windowsHide: true });
    let stdout = ''; proc.stdout.on('data', (d) => { stdout += d; });
    let stderr = ''; proc.stderr.on('data', (d) => { stderr += d; });
    proc.once('exit', (status) => {
      let receipt = null;
      try { receipt = JSON.parse(status === 0 ? stdout : stderr); } catch { /* left null */ }
      resolve({ status, stdout, stderr, receipt });
    });
  });
}

const lines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const received = (recv) => lines(recv).map((l) => JSON.parse(l).text);
const deathTexts = (recv) => received(recv).filter((t) => /worker w1 died/.test(t));

// A real headless run, its orchestrator's prompt turn held open by a gate nothing writes (so the idle rule never closes the run and the
// resume line's answer never lands), and this process attached as the run's worker adapter on the pid the run named.
async function startRun(dir) {
  const dataDir = `${dir}/.belay`;
  const recv = `${dir}/orch-recv.jsonl`; // every line the orchestrator is sent, as the fake received it
  const holds = `${dir}/holds.jsonl`; // each new moment the run's own poll recorded
  const { specPath, runId, orchestratorDir } = makeSpec(dir, { poll_ms: 50 });
  const cliProc = runCli(specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_ANSWER_GATE_FILE: `${dir}/orch.gate`, FAKE_RECV_FILE: recv, BELAY_TEST_HOLDS_FILE: holds });
  const core = await connectOrchestratorCore(dataDir, runId, cliProc);
  const m = createRunManager({ core, dataDir, runId, paths: { claudeExe: FAKE_CLAUDE, userSettings: USER_SETTINGS } });
  const control = createWorkerControl({ redeem: null, dataDir, manager: m, pid: cliProc.proc.pid });
  await control.listen();
  assert.ok(await waitForFileLine(`${orchestratorDir}/stream.jsonl`, '"subtype":"init"', SLOW), "the orchestrator's prompt turn never began");
  return { dataDir, runId, recv, holds, cliProc, core, m, control };
}

async function teardown({ m, core, control, cliProc, dir, dataDir, runId }, pids) {
  if (cliProc && cliProc.proc.exitCode === null && runId && dataDir) { try { await cliAsync(['stop', runId], dataDir); } catch { /* best effort */ } await waitForExit(cliProc.proc, 8000); }
  if (control) { try { await control.close(); } catch { /* best effort */ } }
  if (m) { try { await m.shutdown(); } catch { /* best effort */ } }
  for (const p of pids) require('../crash.cjs').crash(p.pid, p.created); // by the row's own creation time, or no signal
  await releaseCore(core);
  if (cliProc && cliProc.proc.exitCode === null) { try { await P.killTree(cliProc.proc); } catch { /* best effort */ } }
  cleanup(dir);
}

test('a restart whose relaunch meets a real run pause is refused, leaves the worker dead, holds its death wake until the run resume, and a restart after the resume is accepted', { timeout: 240000 }, async () => {
  const dir = sandbox();
  const pids = [];
  let ctx = {};
  let release; const gate = new Promise((r) => { release = r; }); // released first in the finally, so a failed assertion never leaves the restart stuck
  try {
    ctx = await startRun(dir);
    const { core, m, dataDir, runId } = ctx;
    const wt = `${dir}/w1-wt`; fs.mkdirSync(wt, { recursive: true });
    const first = await m.spawn({ substrate: 'claude-code', worktree: wt, prompt: 'hello', worker_id: 'w1' });
    pids.push({ pid: first.pid, created: first.pid_created });
    await m._waitTurn('w1', SLOW);
    assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'running', 'precondition: the worker is up and idle');

    // The seam: the write of the old life's `stopped` row returns (the old process is gone), then waits for the test.
    let entered; const stalled = new Promise((r) => { entered = r; });
    const write = core.worker.write; let armed = true;
    core.worker.write = async (row) => { const out = await write(row); if (armed && row.id === 'w1' && row.state === 'stopped') { armed = false; entered(); await gate; } return out; };
    const restarted = m.restart({ worker_id: 'w1', first_turn_timeout_ms: SLOW }).then((x) => ({ ok: x }), (e) => ({ err: e }));
    let timer;
    const bound = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`waited ${SLOW} ms for the stopped row of w1 to be written`)), SLOW); });
    try {
      await Promise.race([stalled, bound, restarted.then((o) => { throw new Error(`the restart settled before the stopped row was written: ${JSON.stringify(o).slice(0, 400)}`); })]);
    } finally { clearTimeout(timer); }
    assert.strictEqual(P.pidAlive(first.pid), false, 'the old process has ended when the pause is given');

    // The real run pause: the CLI's `belay pause <run>` reaches the run's owner, which writes the run row paused and then each live worker.
    const p = await cliAsync(['pause', runId], dataDir);
    assert.strictEqual(p.status, 0, `${p.stdout} / ${p.stderr}`);
    assert.strictEqual(p.receipt.paused, true);
    assert.deepStrictEqual(p.receipt.workers, [], 'the pause found no live worker: the restarting one has no process');
    assert.ok(Number.isInteger(currentRunRow(dataDir, runId).paused_at), 'the run row says paused');
    release();
    const out = await restarted;

    // (1) refused for the run's pause, and the text names the remedy
    assert.ok(out.err, `the restart was refused: ${JSON.stringify(out)}`);
    assert.strictEqual(out.err.code, 'E_PAUSED');
    assert.strictEqual(out.err.detail.pause_scope, 'run');
    assert.strictEqual(out.err.detail.launched, false);
    assert.match(out.err.message, /a run resume will not bring it back: restart it after the resume/);
    // (2) no process was started; the row is dead, not parked or paused
    await m._worker('w1').queue;
    const dead = await core.worker.get({ worker_id: 'w1' });
    assert.strictEqual(dead.state, 'dead', JSON.stringify(dead));
    assert.strictEqual(dead.pid, first.pid, 'the row still names the old process: no new pid was written');
    assert.ok(!m._worker('w1').child, 'no child process is held for the worker');

    // (3) while the run is paused nothing about the death reaches the orchestrator (a poll of the paused run has been recorded)
    assert.ok(await waitUntil(() => lines(ctx.holds).some((l) => /run paused/.test(l)), SLOW, 25), 'no poll of the paused run was recorded');
    assert.deepStrictEqual(deathTexts(ctx.recv), [], 'no death wake was sent to the orchestrator while the run is paused');

    // (4) the real run resume: the death reaches the orchestrator exactly once, after the resume line. Any death the resume receipt
    // lists as held is w1's, and at most one.
    const r = await cliAsync(['resume', runId], dataDir);
    assert.strictEqual(r.status, 0, `${r.stdout} / ${r.stderr}`);
    assert.strictEqual(r.receipt.resumed, true);
    const heldDeaths = r.receipt.held_wakes.filter((w) => w.event === 'death');
    assert.ok(heldDeaths.length <= 1 && heldDeaths.every((w) => w.worker_id === 'w1'), `held deaths: ${JSON.stringify(r.receipt.held_wakes)}`);
    assert.ok(await waitUntil(() => deathTexts(ctx.recv).length >= 1, SLOW, 25), 'the death wake was never delivered after the resume');
    const got = received(ctx.recv);
    const resumeAt = got.findIndex((t) => /has been resumed now/.test(t));
    assert.ok(resumeAt >= 0, `the resume line was sent: ${JSON.stringify(got)}`);
    assert.strictEqual(deathTexts(ctx.recv).length, 1, 'delivered once');
    assert.ok(got.findIndex((t) => /worker w1 died/.test(t)) > resumeAt, 'the death wake follows the resume line');
    assert.match(deathTexts(ctx.recv)[0], /relaunch refused: E_PAUSED/);

    // (5) a restart after the resume is accepted and the worker runs; no second death wake follows
    const again = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: SLOW });
    assert.ok(again.new_pid && again.new_pid !== first.pid, 'a new process was started');
    pids.push({ pid: again.new_pid, created: again.pid_created });
    assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'running');
    assert.strictEqual(deathTexts(ctx.recv).length, 1, 'still the one death wake');
  } finally { release(); await teardown({ ...ctx, dir }, pids); }
});
