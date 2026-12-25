'use strict';
// run-budget-pause.test.cjs — a budgeted `belay run` end to end with the fake Claude Code executable: a usage row past 90 percent of
// the limit pauses the run with a budget reason and a recorded detail; the orchestrator is woken once, past the hold; the resume is
// refused without a raise or an override, and each of --budget and --over-budget lets it through and is recorded on the run row.
// Scaffolding as tests/cli/run-embedder-pause.test.cjs: a real `belay run` subprocess, and this process the orchestrator's core.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const {
  ROOT, CLI, sandbox, cleanup, waitUntil, waitForExit, makeSpec, runCli, connectOrchestratorCore, currentRunRow, releaseCore,
} = require('./stop-helpers.cjs');
const P = require('../../src/run/process.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;

function cli(args, dataDir) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [CLI, ...args, '--data', dataDir, '--json'], { cwd: ROOT, windowsHide: true });
    let stdout = ''; proc.stdout.on('data', (d) => { stdout += d; });
    let stderr = ''; proc.stderr.on('data', (d) => { stderr += d; });
    proc.once('exit', (status) => {
      let json = null;
      try { json = JSON.parse(status === 0 ? stdout : stderr); } catch { /* left null */ }
      resolve({ status, stdout, stderr, json });
    });
  });
}

const pausedRow = (dataDir, runId) => waitUntil(() => { const r = currentRunRow(dataDir, runId); return r && r.paused_at && r.pause_parks ? r : null; }, 30000, 200);
// The guard writes the pause event after the pause itself has landed (it re-reads the row first), so the row showing the pause is not
// yet the event: wait for the run row's budget record to carry n pause events, and return the row.
const pauseEventsOf = (dataDir, runId) => { const r = currentRunRow(dataDir, runId); return r && r.budget ? JSON.parse(r.budget).events.filter((e) => e.type === 'pause') : []; };
const pauseEvents = (dataDir, runId, n) => waitUntil(() => (pauseEventsOf(dataDir, runId).length >= n ? currentRunRow(dataDir, runId) : null), 30000, 200);

test('a finished run whose last turn takes it past 90 percent ends before its time bound, and its receipt says so, with --json too', { timeout: 120000 }, async () => {
  const dir = sandbox();
  let cliProc;
  try {
    const dataDir = `${dir}/.belay`;
    const { specPath, runId } = makeSpec(dir, { poll_ms: 300, budget_usd: 1, timeout_ms: 60000 });
    cliProc = runCli(specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_COST_BASE: '0.95' }); // --json
    const exit = await waitForExit(cliProc.proc, 50000);
    assert.ok(exit && exit.code === 0, `${JSON.stringify(exit)} ${cliProc.stdout} ${cliProc.stderr}`);
    const receipt = JSON.parse(cliProc.stdout);
    assert.match(receipt.ended_by, /stdin closed$/);
    assert.strictEqual(receipt.pauses.length, 0);
    assert.strictEqual(receipt.ended_over_budget.limit_usd, 1);
    assert.match(require('../../src/cli/run-render.cjs').renderText(receipt), /ended over 90% of its budget \(\$0\.95 of \$1\.00/);
    assert.deepStrictEqual(JSON.parse(currentRunRow(dataDir, runId).budget).events.map((e) => e.type), ['ended']);
  } finally {
    if (cliProc && cliProc.proc.exitCode === null) { try { await P.killTree(cliProc.proc); } catch { /* best effort */ } }
    cleanup(dir);
  }
});

const record = (core, cost) => core.usage.record({ worker_id: 'w1', substrate: 'claude-code', turn: 1, cost_usd: cost, cost_basis: 'delta-of-cumulative' });

test('a budgeted run pauses at 90 percent, wakes the orchestrator once, and resumes only with a raise or an override', { timeout: 300000 }, async () => {
  const dir = sandbox();
  let core, cliProc, dataDir, runId;
  try {
    dataDir = `${dir}/.belay`;
    const made = makeSpec(dir, { poll_ms: 300, budget_usd: 10 });
    runId = made.runId;
    cliProc = runCli(made.specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_ANSWER_DELAY_MS: '60000' }, undefined, []); // the text form: its window must say that the run is paused
    core = await connectOrchestratorCore(dataDir, runId);
    const row0 = currentRunRow(dataDir, runId);
    assert.strictEqual(row0.budget_usd, 10);

    await record(core, 8.5);
    assert.strictEqual(currentRunRow(dataDir, runId).paused_at, null, 'under 90 percent: no pause');
    await record(core, 1.0);
    const row = await pausedRow(dataDir, runId);
    assert.ok(row, 'the run never paused');
    assert.ok(await pauseEvents(dataDir, runId, 1), 'the pause event was never written');
    assert.match(row.paused_by, /^operator:\d+ \[budget \(run, \$9\.50 of \$10\.00 reported\)\]$/);
    const budget = JSON.parse(currentRunRow(dataDir, runId).budget);
    const ev = budget.events.find((e) => e.type === 'pause');
    assert.strictEqual(ev.basis, 'reported');
    assert.ok(Math.abs(ev.spent_after_parks - 9.5) < 0.05, `about 9.5 (the headless orchestrator's own cost is counted): ${ev.spent_after_parks}`);

    const told = () => cliProc.stdout.split('\n').filter((l) => l.includes(`belay resume ${runId} --budget`));
    assert.ok(await waitUntil(() => told().length === 1, 30000), `the run's own window says it once: ${cliProc.stdout}`);
    assert.match(told()[0], /is paused: it reached its budget \(\$9\.50 of \$10\.00/);

    const refused = await cli(['resume', runId], dataDir);
    assert.notStrictEqual(refused.status, 0);
    assert.match(refused.stderr + refused.stdout, /--over-budget/);
    assert.ok(currentRunRow(dataDir, runId).paused_at, 'a refused resume leaves the run paused');
    const low = await cli(['resume', runId, '--budget', '9'], dataDir);
    assert.notStrictEqual(low.status, 0);

    const raised = await cli(['resume', runId, '--budget', '20'], dataDir);
    assert.strictEqual(raised.status, 0, `${raised.stdout} / ${raised.stderr}`);
    const after = currentRunRow(dataDir, runId);
    assert.strictEqual(after.paused_at, null);
    assert.strictEqual(after.budget_usd, 20);
    assert.ok(JSON.parse(after.budget).events.some((e) => e.type === 'raise' && e.old === 10 && e.new === 20 && /^operator:/.test(e.by)));

    await record(core, 9.0); // 18.5 of 20: past 90 percent again
    assert.ok(await pausedRow(dataDir, runId), 'a second breach pauses again');
    assert.ok(await pauseEvents(dataDir, runId, 2), 'the second pause event was never written');
    assert.ok(await waitUntil(() => told().length === 2, 30000), 'the second pause is said too');
    const over = await cli(['resume', runId, '--over-budget'], dataDir);
    assert.strictEqual(over.status, 0, `${over.stdout} / ${over.stderr}`);
    assert.ok(JSON.parse(currentRunRow(dataDir, runId).budget).events.some((e) => e.type === 'override' && e.override === true));
    const pausesBefore = pauseEventsOf(dataDir, runId).length;
    await record(core, 100); // past the run limit, which the override no longer enforces
    // The guard checks rows in order on one chain, and an overridden run limit writes nothing, so there is nothing to wait on for this
    // row alone. A later breach that must pause is the ordered marker: a task with its own limit (not covered by the run override), then
    // a row charged to it past 90 percent. When that pause lands, the check for the $100 row, queued before it, has already run.
    const limited = await core.task.create({ spec: 'a task with its own limit', budget_usd: 1 });
    await core.usage.record({ worker_id: 'w1', substrate: 'claude-code', turn: 2, task_id: limited.id, cost_usd: 0.95, cost_basis: 'delta-of-cumulative' });
    assert.ok(await pausedRow(dataDir, runId), 'the task limit pauses the run, after the $100 row was checked');
    assert.ok(await pauseEvents(dataDir, runId, pausesBefore + 1), 'the task limit pause event was never written');
    const added = pauseEventsOf(dataDir, runId).slice(pausesBefore);
    assert.deepStrictEqual(added.map((e) => [e.scope, e.task_id]), [['task', limited.id]], 'the $100 row caused no run-scope pause: the only new pause is the task\'s');
  } finally {
    if (cliProc && cliProc.proc.exitCode === null) { try { await cli(['stop', runId], dataDir); } catch { /* best effort */ } await waitForExit(cliProc.proc, 15000); }
    await releaseCore(core);
    if (cliProc && cliProc.proc.exitCode === null) { try { await P.killTree(cliProc.proc); } catch { /* best effort */ } }
    cleanup(dir);
  }
});
