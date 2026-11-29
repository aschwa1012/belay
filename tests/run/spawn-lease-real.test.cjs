'use strict';
require('../helpers/tmp.cjs');
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// spawn-lease-real.test.cjs — the spawn-lease fix (policy-steps-run.cjs spawnedLease) leans on the real spawn answering `lease_id`, the id of the lease it wrote. The real run
// manager reached the way the plan reaches it (spawnFor(manager)(stepCore)), the real core, the fake claude and the fake codex (never a real session), one case per spawn path
// of the plan, with the arguments that path passes: the build step, the review hand-over, a fix round's fresh builder, and a relaunch (a builder, a reviewer, a Codex builder).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createRunManager } = require('../../src/run/index.cjs');
const { spawnFor } = require('../../src/run/policy-steps-run.cjs');
const { openCore } = require('../../src/core/index.cjs');
const rows = require('../../src/core/rows.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');

const fake = (n) => path.join(__dirname, 'fakes', n).split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

function repo(dir, name) {
  const wt = `${dir}/${name}`;
  fs.mkdirSync(wt);
  const git = (...a) => assert.strictEqual(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: wt, windowsHide: true }).status, 0);
  git('init', '-q'); fs.writeFileSync(`${wt}/a.txt`, 'one\n'); git('add', 'a.txt'); git('commit', '-q', '-m', 'base');
  return wt;
}

// Each case: the path, and how the plan calls env.spawn there (the arguments of the call site). `review: true` makes the task a review of finished work.
const CASES = [
  { path: 'build step (policy-steps-run.cjs:294), Claude Code', args: { substrate: 'claude-code', agent_type: 'coder' } },
  { path: 'build step, Codex, turn held open (the normal return, manager.cjs:294)', args: { substrate: 'codex', agent_type: 'coder' }, env: { FAKE_CODEX_GATE_FILE: 'GATE' }, state: 'running' },
  { path: 'build step, Codex whose turn ends before the running row (the settled-idle return, manager.cjs:290)', args: { substrate: 'codex', agent_type: 'coder' }, env: { FAKE_CODEX_TURN_MS: '20', FAKE_CODEX_NO_TOOLS_LIST: '1' }, toolsListAtSettle: true, state: 'idle' }, // the fake writes no tools/list: the test writes it as the exit's idle row is written, so the ready gate cannot pass before the process has settled
  { path: 'review hand-over deliver (policy-steps-run.cjs:237)', args: { substrate: 'claude-code', agent_type: 'reviewer', worker_id: undefined }, review: true },
  { path: 'fix round fresh builder (policy-rounds-run.cjs:148), with its prompt', args: { substrate: 'claude-code', agent_type: 'coder', prompt: 'fix the finding' } },
  { path: 'relaunch of a builder (policy-relaunch.cjs:113)', args: { substrate: 'claude-code', agent_type: 'coder' } },
  { path: 'relaunch of a reviewer (policy-relaunch.cjs:113), with its findings prompt', args: { substrate: 'claude-code', agent_type: 'reviewer', prompt: 'judge these findings' }, review: true },
  { path: 'relaunch of a Codex builder (policy-relaunch.cjs:113)', args: { substrate: 'codex', agent_type: 'coder' }, env: { FAKE_CODEX_GATE_FILE: 'GATE' }, state: 'running' },
];

test('every spawn path of the plan answers the id of the lease it wrote for that task and worker', { timeout: 120000 }, async () => {
  const dir = sandbox();
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  const opened = [];
  const saved = { ...process.env };
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  let m = null;
  try {
    await core.run.attach({ adapter_pid: process.pid });
    m = createRunManager({ core: core.harness(), dataDir: dir, runId: 'test-run', paths: { claudeExe: fake('fake-claude.cjs'), codexExe: fake('fake-codex.cjs'), userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    // The seam for the settled-idle case: the ready gate of a Codex worker passes on a tools/list line in its adapter log. The case's fake writes none; this hook
    // writes it when the manager calls worker.write with an `idle` row of that worker once the worker has settled (its exit handled), so ready can only be
    // established on a settled worker and the running row cannot be written. The turn end's own `idle` row is not enough: it is written while the process
    // can still be alive (a slow teardown), and a ready gate passed then writes `running` and takes the normal return. No timing is involved in the order.
    const harness = core.harness();
    const realWrite = harness.worker.write.bind(harness.worker);
    let atIdle = null;
    harness.worker.write = async (row) => {
      if (atIdle && row.id === atIdle && row.state === 'idle' && m._worker(atIdle).settled) { const id = atIdle; atIdle = null; fs.appendFileSync(m._worker(id).adapterLogPath, `${JSON.stringify({ at: Date.now(), dir: 'out', method: 'tools/list', id: 1 })}\n`); }
      return realWrite(row);
    };
    const env = { spawn: spawnFor(m)(core.harness()) }; // the plan's wiring; stepCore here is the harness view, not the policyAs(seq) view the executor stamps (that needs an open claim), so only its task.assign is shared
    for (const [i, c] of CASES.entries()) {
      const wt = repo(dir, `wt${i}`);
      let task;
      if (c.review) {
        const work = await core.task.create({ spec: `work ${i}`, acceptance: PASS });
        const wid = `coder${i}`;
        await core.worker.write({ id: wid, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${wid}`, last_event_at: Date.now(), worktree: wt });
        const cw = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: wid }), embed: false });
        opened.push(cw);
        const a0 = await core.task.assign({ task_id: work.id, worker_id: wid });
        await cw.lease.release({ lease_id: a0.new_lease.id, reason: 'done' });
        assert.strictEqual((await core.task.evaluate({ task_id: work.id, worktree: wt })).state, 'done');
        task = await core.task.create({ spec: `review ${i}`, depends_on: [work.id], acceptance: { verdict: true } });
      } else task = await core.task.create({ spec: `build ${i}`, acceptance: PASS });
      Object.assign(process.env, saved, c.env || {}); if (process.env.FAKE_CODEX_GATE_FILE === 'GATE') process.env.FAKE_CODEX_GATE_FILE = `${dir}/never-created-${i}`;
      const worker_id = `w${i}`;
      if (c.toolsListAtSettle) atIdle = worker_id;
      const row = await env.spawn({ ...c.args, worktree: wt, task_id: task.id, worker_id: c.args.worker_id === undefined && c.review && c.path.startsWith('review hand-over') ? undefined : worker_id });
      restore();
      assert.ok(row && row.id, `${c.path}: the spawn answered a row`);
      if (c.state) assert.strictEqual(row.state, c.state, `${c.path}: the case took the return line it names`);
      assert.strictEqual(typeof row.lease_id, 'string', `${c.path}: the answer names a lease_id (${JSON.stringify(Object.keys(row))})`);
      const lease = rows.currentLeaseForTask(core.owner.store, task.id);
      assert.ok(lease, `${c.path}: the spawn wrote a lease for the task`);
      assert.strictEqual(lease.holder, row.id, `${c.path}: the lease is the spawned worker's`);
      assert.strictEqual(row.lease_id, lease.id, `${c.path}: lease_id is the id of the lease row written for that task and worker`);
      await m.stop({ worker_id: row.id }); // each worker ends before the next case, by the manager that spawned it
    }
  } finally {
    restore();
    if (m) { try { await m.shutdown(); } catch { /* best effort */ } }
    for (const c of opened) await c.close();
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
});
