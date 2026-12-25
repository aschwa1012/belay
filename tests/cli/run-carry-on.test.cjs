'use strict';
// run-carry-on.test.cjs — `belay run <spec> --continue <run-id>`: a run that has ended goes on under its own id, though its spec names none, and the
// new orchestrator is told what the run left. The earlier life is written to the store here; the carried-on one is a real `belay run` with the fake Claude.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { ROOT, CLI, sandbox, cleanup, makeSpec, currentRunRow, readStoreCopy } = require('./stop-helpers.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { takeContinue, sectionOf } = require('../../src/cli/run-carry-on.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const RUN = 'ended-run';

// A run that was stopped while w1 worked on `half-done`: its worker is stopped and still holds the task, as an orderly end leaves it.
// `raise`: the limit it was given and the one the user raised it to; `usage`: what its orchestrator cost.
async function endedRun(dataDir, { raise = null, usage = null } = {}) {
  const operator = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await operator.run.attach({ adapter_pid: process.pid, ...(raise ? { budget_usd: raise[0] } : {}) });
  if (raise) await operator.run.setBudget({ budget_usd: raise[1], budget: { events: [{ type: 'raise', scope: 'run', old: raise[0], new: raise[1] }] } });
  const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
  await orch.task.create({ id: 'half-done', spec: 'work that was under way', policy: null });
  await orch.worker.write({ id: 'w1', substrate: 'claude-code', state: 'running', pid: process.pid, session_id: 's1' });
  await orch.task.assign({ task_id: 'half-done', worker_id: 'w1' });
  await orch.worker.write({ id: 'w1', state: 'stopped', exited_at: Date.now(), exit_code: 0 });
  await orch.close();
  await operator.run.end({ exit_reason: 'the time limit was reached', ...(usage ? { usage } : {}) });
  await operator.shutdownOwner(); await operator.close();
}

async function withSpec(body, over = {}) {
  const dir = sandbox(); const dataDir = `${dir}/.belay`;
  try {
    const { specPath, orchestratorDir } = makeSpec(dir, { poll_ms: 200, ...over });
    const { run_id: _named, ...spec } = JSON.parse(fs.readFileSync(specPath, 'utf8')); // as the specs belay writes: no run_id
    fs.writeFileSync(specPath, JSON.stringify(spec));
    const go = (...flags) => {
      const r = spawnSync(process.execPath, [CLI, 'run', specPath, ...flags, '--data', dataDir, '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, CLAUDE_CONFIG_DIR: `${dir}/claude`, BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_RECV_FILE: `${dir}/recv.jsonl` } });
      const out = r.status === 0 ? r.stdout : r.stderr;
      return { ...r, receipt: out.includes('{\n') ? JSON.parse(out.slice(out.indexOf('{\n'))) : null };
    };
    const received = () => { try { return fs.readFileSync(`${dir}/recv.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).text); } catch { return []; } };
    await body({ dir, dataDir, orchestratorDir, go, received });
  } finally { cleanup(dir); }
}

// What an interactive session of the run leaves: its row with the estimate of the guard's last budget check (`checked`), if the run had a limit, the launch marker,
// and a transcript that has gone on since. `crashed`: no end was written and its process is gone.
async function interactiveLife({ dir, dataDir, orchestratorDir, checked, crashed }) {
  const operator = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  const { epoch } = await operator.run.attach({ adapter_pid: crashed ? require('../helpers/dead-pid.cjs').deadPid() : process.pid, run_mode: 'interactive', ...(checked ? { budget_usd: 50 } : {}) });
  if (checked) await operator.run.setBudget({ budget: { events: [], orchestrator: { counted: false, estimate: true, priced: true, usd: checked, at: 7 } } });
  if (!crashed) await operator.run.end({ exit_reason: 'the session was closed' });
  await operator.shutdownOwner(); await operator.close();
  const file = `${dir}/claude/projects/p/s1.jsonl`;
  for (const d of [`${dir}/claude/projects/p`, orchestratorDir]) fs.mkdirSync(d, { recursive: true });
  const message = (id) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }); // $2
  fs.writeFileSync(file, `${message('m1')}\n${message('m2')}\n${message('m3')}\n`);
  fs.writeFileSync(`${orchestratorDir}/run-start.json`, JSON.stringify({ run_id: RUN, epoch, mode: 'interactive', started_at: 1, launcher_pid: 1, session_id: 's1', session_file: file }));
}

test('an ended run goes on under its id, its orchestrator is told what was left, and the end says how to go on again', { timeout: 180000 }, () => withSpec(async ({ dataDir, go, received }) => {
  await endedRun(dataDir);
  const r = go('--continue', RUN);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.receipt.run_id, RUN);
  assert.strictEqual(currentRunRow(dataDir, RUN).epoch, 2);

  const [prompt] = received();
  assert.match(prompt, /line one of the prompt/);
  assert.match(prompt, /the time limit was reached/);
  assert.match(prompt, /half-done.*w1/);

  // The task is still not done, and nothing failed: the end names the way on all the same.
  const { lineOf } = require('../../src/cli/run-continue.cjs');
  assert.match(lineOf(r.receipt.continue, RUN) || '', /--continue ended-run/);
}));

test('a run that crashed and goes on does not announce the turns and the idle workers of its earlier life', { timeout: 180000 }, () => withSpec(async ({ dataDir, go }) => {
  const { deadPid } = require('../helpers/dead-pid.cjs');
  const operator = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await operator.run.attach({ adapter_pid: deadPid() });
  const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
  await orch.worker.write({ id: 'w1', substrate: 'codex', state: 'idle', pid: deadPid(), session_id: 's1', turns: 3 });
  await orch.close();
  await operator.shutdownOwner(); await operator.close();
  const r = go('--continue', RUN);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readStoreCopy(dataDir, (db) => db.prepare("SELECT state FROM worker WHERE id = 'w1' ORDER BY seq DESC LIMIT 1").get()).state, 'dead');
  assert.deepStrictEqual(r.receipt.wakes.filter((w) => w.worker_id === 'w1'), []);
}));

test('the earlier orchestrator\'s cost and a raised limit go on with the run: the end, the budget, belay agents and belay receipts show one figure', { timeout: 180000 }, () => withSpec(async ({ dataDir, orchestratorDir, go }) => {
  await endedRun(dataDir, { raise: [2, 20], usage: { orch_cost_usd: 3, orch_turns: 4 } }); // over the limit of the spec: only the raise lets it go on
  const r = go('--continue', RUN);
  assert.strictEqual(r.status, 0, r.stderr);
  const o = r.receipt.cost.orchestrator, total = 3 + o.session_usd;
  assert.ok(o.session_usd > 0 && Math.abs(o.usd - total) < 1e-9, JSON.stringify(o));
  const row = currentRunRow(dataDir, RUN), rec = JSON.parse(row.budget);
  assert.deepStrictEqual([row.budget_usd, rec.orchestrator.base], [20, 3]);

  const read = async (cmd, ...argv) => (await require(`../../src/cli/${cmd}.cjs`).run({ argv: [RUN, ...argv], cwd: ROOT, dataDir, dataDirGiven: true })).json;
  const agents = (await read('cmd-agents', '--dir', orchestratorDir)).agents.find((a) => a.id === 'orchestrator'), receipt = (await read('cmd-receipts')).orchestrator;
  for (const x of [agents, receipt]) assert.ok(Math.abs(x.cost_usd - total) < 1e-9 && x.cost_earlier.usd === 3, JSON.stringify(x));

  // The earlier life was cut by its time limit, so its last turn may be missing: the totals are lower bounds and say so.
  const totals = [await read('cmd-agents', '--dir', orchestratorDir), await read('cmd-receipts')].map((j) => (j.footer || j.totals).cost_at_least);
  assert.deepStrictEqual(totals, [true, true]);

  // Before the new orchestrator has ended a turn, the stream's newest result line is the earlier one's: it is not counted beside that session's own figure.
  const { orchestratorRow } = require('../../src/cli/cmd-agents.cjs');
  const early = (since) => orchestratorRow({ id: RUN, orch_earlier: { sessions: 1, usd: 3 }, orch_since: since, alive: true }, `${orchestratorDir}/early.jsonl`).cost_usd;
  fs.writeFileSync(`${orchestratorDir}/early.jsonl`, '{"type":"user","timestamp":"2026-01-01T00:00:00.000Z"}\n{"type":"result","total_cost_usd":3}\n');
  assert.deepStrictEqual([early(Date.parse('2026-01-02T00:00:00Z')), early(Date.parse('2025-12-31T00:00:00Z'))], [null, 3]);
}, { budget_usd: 2 }));

for (const [name, how] of [['an orderly end, with a budget', { checked: 2, crashed: false }], ['a crash, with no budget', { checked: null, crashed: true }]]) {
  test(`an interactive session is counted with the turns after its last budget check, after ${name}, and once however often the run goes on`, { timeout: 180000 }, () => withSpec(async (s) => {
    await interactiveLife({ ...s, ...how }); // the last budget check saw $2 of its $6
    const costs = [];
    for (let n = 1; n <= 2; n += 1) {
      const r = s.go('--continue', RUN);
      assert.strictEqual(r.status, 0, r.stderr);
      const o = r.receipt.cost.orchestrator;
      assert.deepStrictEqual([o.earlier.sessions, o.earlier.estimated_usd, o.earlier.unknown], [n, 6, 0], JSON.stringify(o));
      costs.push(o);
    }
    assert.ok(Math.abs(costs[1].earlier.usd - costs[0].session_usd) < 1e-9, 'the headless session between is counted once too');
    const core = await openCore({ dataDir: s.dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
    try { assert.deepStrictEqual((await core.run.list({})).runs[0].orch_earlier, costs[1].earlier); } finally { await core.shutdownOwner(); await core.close(); }
  }, how.checked ? { budget_usd: 50 } : {}));
}

test('--continue never starts another run: an id the store does not know, one the spec contradicts, and no id at all are refused', { timeout: 180000 }, () => withSpec(async ({ dataDir, orchestratorDir, go }) => {
  await endedRun(dataDir);
  for (const flags of [['--continue', 'no-such-run'], ['--continue']]) {
    const r = go(...flags);
    assert.notStrictEqual(r.status, 0, `${flags.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, flags[1] ? /no-such-run/ : /--continue <run-id>/);
  }
  assert.ok(!fs.existsSync(orchestratorDir), 'nothing was started');
  assert.deepStrictEqual(readStoreCopy(dataDir, (db) => db.prepare('SELECT DISTINCT id FROM run').all().map((x) => x.id)), [RUN]);

  const { parseSpec } = require('../../src/cli/run-spec.cjs');
  const { specPath } = makeSpec(sandboxOf(orchestratorDir), { run_id: 'another' });
  assert.match(parseSpec(specPath, ROOT, { continueId: RUN }).error || '', /another/);
}));

test('after a crash the section says so and that the worker\'s process is gone, though the rows still say it runs; a deleted tree is named', async () => {
  const dir = sandbox(); const dataDir = `${dir}/.belay`;
  const operator = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  try {
    fs.mkdirSync(`${dir}/repo`);
    await operator.run.attach({ adapter_pid: process.pid, project_dir: `${dir}/repo` });
    const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
    for (const a of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base']]) assert.strictEqual(spawnSync('git', a, { cwd: `${dir}/repo`, windowsHide: true }).status, 0);
    const [t] = (await orch.task.create({ tasks: [{ id: 'half-done', spec: 'x', policy: null, worktree: true }] })).tasks;
    await orch.worker.write({ id: 'w1', substrate: 'claude-code', state: 'running', pid: process.pid, worktree: t.worktree.path });
    await orch.task.assign({ task_id: 'half-done', worker_id: 'w1' });
    fs.rmSync(t.worktree.path, { recursive: true, force: true });
    // The worker dies with nobody left to write it: the row still says it runs, and the pid check of the same read does not answer.
    const list = async (a) => ({ workers: (await operator.worker.list(a)).workers.map((w) => ({ ...w, pid_alive: false })) });
    const text = await sectionOf({ core: { run: operator.run, task: operator.task, permission: operator.permission, worker: { list } }, runId: RUN });
    assert.match(text, /without recording an end/);
    assert.match(text, /half-done: under way; held by w1 \(its process is gone\); branch belay\/half-done; ITS TREE IS NO LONGER ON DISK/);
    await orch.close();
  } finally { await operator.shutdownOwner(); await operator.close(); cleanup(dir); }
});

test('the word after --continue is the run id unless it is the spec path', () => {
  const take = (...argv) => { const { id, rest } = takeContinue(argv, ROOT); return [id, ...rest]; };
  assert.deepStrictEqual(take('--continue', 'spec.json'), [null, 'spec.json']);
  assert.deepStrictEqual(take('--continue', 'package.json', '--effort', 'high'), [null, 'package.json', '--effort', 'high']);
  assert.deepStrictEqual(take('spec.json', '--continue', 'r.json'), ['r.json', 'spec.json']);
  assert.deepStrictEqual(take('--interactive', '--continue', 'r1'), ['r1', '--interactive']);
  assert.deepStrictEqual(take('--continue=r1', 'spec.json'), ['r1', 'spec.json']);
});

const sandboxOf = (orchestratorDir) => orchestratorDir.replace(/\/orch$/, '');
