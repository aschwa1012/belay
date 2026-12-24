'use strict';
require('../helpers/tmp.cjs');
// continue-life.cjs - one life of a real `belay run` with a real run manager and plan executor in the calling process (fake Claude), for run-continue-cut-off.test.cjs.
// Run as a program it is the first life: a planned task is built and handed back, then it prints READY with the pids and waits to be ended by them.

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const H = require('./stop-helpers.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const PWIRE = require('../../src/mcp/policy-wire.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { claimBind } = require('../../src/core/bind.cjs');

const FAKE = `${H.ROOT}/tests/run/fakes/fake-claude.cjs`;
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`); };

// `flags`: of `belay run`; `turnMs`: how long the orchestrator's first turn lasts.
async function life(made, dir, flags, turnMs) {
  const dataDir = `${dir}/.belay`;
  const had = (H.currentRunRow(dataDir, made.runId) || {}).epoch || 0;
  const run = H.runCli(made.specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE, FAKE_ANSWER_DELAY_MS: String(turnMs) }, `${dir}/repo`, flags);
  if (!await H.waitUntil(() => { const r = H.currentRunRow(dataDir, made.runId); return r && r.epoch > had; }, 90000)) throw new Error(`no attach: ${run.stderr}`);
  const core = await H.connectOrchestratorCore(dataDir, made.runId, run);
  const manager = createRunManager({ core, dataDir, runId: made.runId, paths: { claudeExe: FAKE, userSettings: `${H.ROOT}/tests/run/fixtures/user-settings.json` } });
  PWIRE.start({ core, manager, opts: { dataDir, runId: made.runId }, run: null });
  return { run, core, manager };
}

async function first(dir, runId) {
  process.env.FAKE_ANSWER_DELAY_MS = '600000'; // the worker's turn stays open after its hand-back
  const L = await life({ specPath: `${dir}/spec.json`, runId }, dir, [], 600000);
  await L.core.task.create({ tasks: [{ id: 't1', spec: 'write a file', policy: PLAN, worktree: true, files_owned: ['f.txt'], acceptance: { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 60000 }] } }] });
  PWIRE.arm();
  if (!await H.waitUntil(async () => (((await L.core.policy.list({})) || {}).rows || []).some((s) => s.step === 'build' && s.outcome === 'done'), 90000)) throw new Error('the builder was not started');
  const t = await L.core.task.get({ task_id: 't1' });
  fs.writeFileSync(`${t.worktree.path}/f.txt`, 'x\n'); git(t.worktree.path, 'add', '.'); git(t.worktree.path, 'commit', '-q', '-m', 'work');
  const b = await L.core.bindOpen({ role: 'worker', run_id: runId, worker_id: t.lease.holder }); const cl = await claimBind(b.pipe, { timeoutMs: 5000 });
  const w = await openCore({ dataDir: `${dir}/.belay`, caller: { ...cl.caller, pid: process.pid }, key: cl.key });
  await w.lease.release({ lease_id: t.lease.id, result: { branch: 'belay/t1', summary: 's' }, notes: [] }); await w.close();
  process.stdout.write(`READY ${JSON.stringify([L.run.proc.pid, process.pid, (await L.core.worker.get({ worker_id: t.lease.holder })).pid])}\n`);
  setInterval(() => {}, 1000);
}

if (require.main === module) first(process.argv[2], process.argv[3]).catch((e) => { console.error(e); process.exit(1); });

module.exports = { life, git };
