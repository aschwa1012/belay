'use strict';
// run-continue-paused.test.cjs — a run whose process dies while the run is paused, started again with `belay run --continue`. Real `belay run`
// processes with the fake Claude Code executable: the first is ended by its exact pid while its row says paused and its worker is parked.
// This process is the worker adapter of each life in turn, bound to that run process's pid as in run-pause.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const {
  ROOT, CLI, sandbox, cleanup, waitUntil, waitForExit, makeSpec, runCli, connectOrchestratorCore, currentRunRow, releaseCore,
} = require('./stop-helpers.cjs');
const { createRunManager, createWorkerControl } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const cmdStatus = require('../../src/cli/cmd-status.cjs');
const P = require('../../src/run/process.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;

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

// One life after another of the same run: `life()` starts a run process, `die()` ends it by its exact pid and gives up its adapter.
async function withLives(specOver, body) {
  const dir = sandbox();
  const s = { dir, dataDir: `${dir}/.belay`, recv: `${dir}/turns.jsonl`, made: makeSpec(dir, { poll_ms: 300, ...specOver }), pids: [] };
  s.runId = s.made.runId;
  s.life = async (flags = [], answerMs = '60000') => {
    s.proc = runCli(s.made.specPath, s.dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_ANSWER_DELAY_MS: answerMs, FAKE_TURN_LOG_FILE: s.recv }, undefined, flags);
    // Not before this life's own attach: a core that finds no owner would become the store's owner itself.
    const had = s.epoch || 0;
    assert.ok(await waitUntil(() => { const r = s.row(); return r && r.epoch > had ? (s.epoch = r.epoch) : null; }, 60000), `the run process never attached: ${s.proc.stderr}`);
    s.core = await connectOrchestratorCore(s.dataDir, s.runId, s.proc);
    s.m = createRunManager({ core: s.core, dataDir: s.dataDir, runId: s.runId, paths: { claudeExe: FAKE_CLAUDE, userSettings: USER_SETTINGS } });
    s.control = createWorkerControl({ redeem: null, dataDir: s.dataDir, manager: s.m, pid: s.proc.proc.pid });
  };
  s.leave = async () => {
    if (s.control) await s.control.close().catch(() => {});
    if (s.m) await s.m.shutdown().catch(() => {}); // a parked worker is left parked
    await releaseCore(s.core);
    s.control = s.m = s.core = null;
  };
  s.die = async () => { s.epoch = s.row().epoch; await s.leave(); process.kill(s.proc.proc.pid); assert.ok(await waitForExit(s.proc.proc, 30000), 'the run process did not end'); };
  s.row = () => currentRunRow(s.dataDir, s.runId);
  s.turns = () => { try { return fs.readFileSync(s.recv, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.kind === 'turn').map((l) => l.text); } catch { return []; } };
  s.line = (re) => waitUntil(() => s.proc.stdout.split('\n').find((l) => re.test(l)), 30000);
  s.parked = () => waitUntil(() => { const r = s.row(); return r && r.paused_at && r.pause_parks ? r : null; }, 30000, 200);
  try { await body(s); } finally {
    if (s.proc && s.proc.proc.exitCode === null && s.proc.proc.signalCode === null) { await cli(['stop', s.runId], s.dataDir).catch(() => {}); await waitForExit(s.proc.proc, 15000); }
    await s.leave();
    for (const p of s.pids) require('../crash.cjs').crash(p.pid, p.created);
    if (s.proc && s.proc.proc.exitCode === null && s.proc.proc.signalCode === null) await P.killTree(s.proc.proc).catch(() => {});
    cleanup(dir);
  }
}
const spend = (s, cost) => s.core.usage.record({ worker_id: 'w1', substrate: 'claude-code', turn: 1, cost_usd: cost, cost_basis: 'delta-of-cumulative' });

test('a budget pause outlives its process: the continued run spends nothing, says why, and a resume with a higher limit brings it and its parked worker back', { timeout: 300000 }, () => withLives({ budget_usd: 10 }, async (s) => {
  await s.life();
  await s.control.listen();
  fs.mkdirSync(`${s.dir}/w1-wt`);
  const w1 = await s.m.spawn({ substrate: 'claude-code', worktree: `${s.dir}/w1-wt`, prompt: 'hello', worker_id: 'w1' });
  s.pids.push({ pid: w1.pid, created: w1.pid_created });
  await spend(s, 9.5);
  const before = await s.parked();
  assert.ok(before, 'the run never paused');
  assert.deepStrictEqual(JSON.parse(before.pause_parks).parked.map((p) => p.worker_id), ['w1']);
  await s.die();
  const had = s.turns().length;

  await s.life(['--continue']);
  assert.match(await s.line(/is paused/) || '', /reached its budget.*belay resume \S+ --budget <usd>/, `${s.proc.stdout} / ${s.proc.stderr}`);
  assert.strictEqual(s.row().paused_by, before.paused_by);
  assert.strictEqual(s.turns().length, had, 'the new orchestrator was given a turn while the run was paused');

  const refused = await cli(['resume', s.runId], s.dataDir);
  assert.match(refused.stderr, /--over-budget/);
  const raised = await cli(['resume', s.runId, '--budget', '20'], s.dataDir);
  assert.strictEqual(raised.status, 0, `${raised.stdout} / ${raised.stderr}`);
  assert.strictEqual(s.row().paused_at, null);
  assert.ok(await waitUntil(() => s.turns().slice(had).some((t) => /line one of the prompt/.test(t)), 30000), `the orchestrator never got its prompt: ${JSON.stringify(s.turns())}`);

  // The new life's adapter is not up yet, as after a real --continue: the worker is brought back once it is.
  assert.deepStrictEqual(raised.json.relaunch_pending, ['w1']);
  await s.control.listen();
  const back = await waitUntil(async () => { const w = await s.core.worker.get({ worker_id: 'w1' }); return w.state === 'running' ? w : null; }, 60000);
  assert.ok(back, `w1 was never relaunched: ${s.proc.stdout}`);
  s.pids.push({ pid: back.pid, created: back.pid_created });
}));

test('a run stopped while its budget had paused it: refused until the limit is raised, then the worker the pause parked comes back, and one the user paused is named', { timeout: 300000 }, () => withLives({ budget_usd: 10 }, async (s) => {
  await s.life();
  await s.control.listen();
  for (const id of ['w1', 'w2']) {
    fs.mkdirSync(`${s.dir}/${id}-wt`);
    const w = await s.m.spawn({ substrate: 'claude-code', worktree: `${s.dir}/${id}-wt`, prompt: 'hello', worker_id: id });
    s.pids.push({ pid: w.pid, created: w.pid_created });
  }
  const byHand = await cli(['pause', 'w2'], s.dataDir);
  assert.strictEqual(byHand.status, 0, `${byHand.stdout} / ${byHand.stderr}`);
  await spend(s, 9.5);
  assert.ok(await s.parked(), 'the run never paused');
  s.epoch = s.row().epoch;
  await s.leave();
  assert.strictEqual((await cli(['stop', s.runId], s.dataDir)).status, 0);
  assert.ok(await waitForExit(s.proc.proc, 60000), 'the run did not end');

  const tooLow = runCli(s.made.specPath, s.dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE }, undefined, ['--continue', s.runId]);
  assert.strictEqual((await waitForExit(tooLow.proc, 60000)).code, 1);
  assert.match(tooLow.stderr, /set "budget_usd" above \$10\.5\d/);
  assert.strictEqual(s.row().epoch, s.epoch, 'nothing was started');

  fs.writeFileSync(s.made.specPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(s.made.specPath, 'utf8')), budget_usd: 40 }));
  await s.life(['--continue', s.runId]); // a life that ends before its orchestrator's first belay call: w1 is not back yet
  await s.leave();
  assert.strictEqual((await cli(['stop', s.runId], s.dataDir)).status, 0);
  assert.ok(await waitForExit(s.proc.proc, 60000), 'the second life did not end');
  await s.life(['--continue', s.runId], '1000');
  assert.ok(await s.line(/w2 is still paused.*belay resume w2/), `${s.proc.stdout} / ${s.proc.stderr}`);
  await s.control.listen(); // the new orchestrator's adapter is up
  const back = await waitUntil(async () => { const w = await s.core.worker.get({ worker_id: 'w1' }); return w.state === 'running' ? w : null; }, 60000);
  assert.ok(back, `w1 was never relaunched: ${s.proc.stdout}`);
  s.pids.push({ pid: back.pid, created: back.pid_created });
  assert.strictEqual((await s.core.worker.get({ worker_id: 'w2' })).state, 'paused');
  const resumed = await cli(['resume', 'w2'], s.dataDir);
  assert.strictEqual(resumed.status, 0, `${resumed.stdout} / ${resumed.stderr}`);
  const w2 = await s.core.worker.get({ worker_id: 'w2' });
  s.pids.push({ pid: w2.pid, created: w2.pid_created });
}));

// The plain command, whole: with the data folder, or, when the folder's name is not safe to paste (a short name such as RUNNER~1), with the words that say to add it.
const plainResume = (runId, before = '') => new RegExp(`${before}Resume it: belay resume ${runId}(?: --data \\S+| \\(add --data and the data folder .*\\))$`, 'm');

test('after --continue a plain belay resume frees the user\'s own pause, and a budget pause whose limit was raised in the spec; the line and the status say so', { timeout: 300000 }, () => withLives({ budget_usd: 10 }, async (s) => {
  await s.life();
  assert.strictEqual((await cli(['pause', s.runId], s.dataDir)).status, 0);
  await s.die();
  await s.life(['--continue']);
  assert.ok(await s.line(/is paused by belay pause.*belay resume/), s.proc.stdout);
  const status = await cmdStatus.run({ argv: [s.runId], cwd: ROOT, dataDir: s.dataDir, dataDirGiven: true });
  assert.match(status.text, plainResume(s.runId));
  const resumed = await cli(['resume', s.runId], s.dataDir);
  assert.strictEqual(resumed.status, 0, `${resumed.stdout} / ${resumed.stderr}`);
  await s.core.run.assertNotPaused({});

  await spend(s, 9.5);
  assert.ok(await s.parked(), 'the budget never paused the run');
  await s.die();
  fs.writeFileSync(s.made.specPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(s.made.specPath, 'utf8')), budget_usd: 40 }));
  await s.life(['--continue'], '1000');
  const plain = plainResume(s.runId, 'is paused: it reached its budget .*');
  assert.ok(await s.line(plain), `${s.proc.stdout} / ${s.proc.stderr}`);
  assert.match((await cmdStatus.run({ argv: [s.runId], cwd: ROOT, dataDir: s.dataDir, dataDirGiven: true })).text, plain);
  await s.leave(); // the run may end soon after the resume, and a core left here would take the store over
  const back = await cli(['resume', s.runId], s.dataDir);
  assert.strictEqual(back.status, 0, `${back.stdout} / ${back.stderr}`);
  const ended = await waitForExit(s.proc.proc, 60000); // the resumed run works its turns and ends as any good run does
  assert.strictEqual(ended && ended.code, 0, `${s.proc.stdout} / ${s.proc.stderr}`);
  assert.doesNotMatch(s.proc.stdout, /to continue:/);
}));

test('a resume with --budget while the continued run is still starting is E_BUSY and leaves the budget record as it was', { timeout: 120000 }, async () => {
  const dir = sandbox(); const dataDir = `${dir}/.belay`; const gate = `${dir}/model.gate`;
  const { specPath, runId } = makeSpec(dir, { budget_usd: 10 });
  let run = null;
  try {
    const earlier = await openCore({ dataDir, caller: { role: 'operator', run_id: runId, pid: process.pid }, embed: false });
    await earlier.run.attach({ adapter_pid: require('../helpers/dead-pid.cjs').deadPid(), budget_usd: 10 });
    const orchestrator = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: runId, pid: process.pid }, embed: false });
    await orchestrator.usage.record({ worker_id: 'w1', substrate: 'claude-code', turn: 1, cost_usd: 9.5, cost_basis: 'delta-of-cumulative' }); // over the limit by itself: a guard that checks too early writes
    await orchestrator.close();
    await earlier.run.setBudget({ budget: { events: [], orchestrator: { counted: true, usd: 3, base: 0, last: 3 }, overrides: { run: false, tasks: ['t1'] }, tasks: { t1: 3, t2: 4 } } });
    await earlier.run.setPaused({ paused: true, by: 'operator:1 [budget (run, $9.50 of $10.00 reported)]' });
    await earlier.shutdownOwner(); await earlier.close();
    const money = () => { const r = currentRunRow(dataDir, runId); return [r.budget_usd, r.budget]; };
    const before = money();
    run = runCli(specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, BELAY_FAKE_CORE: `${ROOT}/tests/cli/fakes/core-fake-embedder.cjs`, BELAY_TEST_SKIP_EMBEDDER_WARMUP: '0', FAKE_EMBEDDER_START_GATE: gate }, undefined, ['--continue']);
    assert.ok(await waitUntil(() => fs.existsSync(`${gate}.began`), 60000, 20), `the start never reached the model: ${run.stderr}`); // it owns the store, and has no orchestrator yet
    const early = await cli(['resume', runId, '--budget', '20'], dataDir);
    assert.strictEqual(early.json && early.json.error && early.json.error.code, 'E_BUSY', early.stderr);
    assert.deepStrictEqual(money(), before);
    fs.writeFileSync(gate, '');
    assert.ok(await waitUntil(() => /is paused: it reached its budget/.test(run.stdout), 60000), run.stderr);
  } finally {
    if (run && run.proc.exitCode === null) { fs.writeFileSync(gate, ''); await cli(['stop', runId], dataDir).catch(() => {}); await waitForExit(run.proc, 15000); if (run.proc.exitCode === null) await P.killTree(run.proc).catch(() => {}); }
    cleanup(dir);
  }
});
