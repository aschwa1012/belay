'use strict';
require('../helpers/tmp.cjs');
// run-continue-cut-off.test.cjs - a run crashes between a worker's hand-back and its evaluation, and is started again with --continue: the plan makes the evaluation
// up, once, before the run ends. Real `belay run`, run manager, plan executor, store and git; fake Claude (claudeExe in continue-life.cjs).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const H = require('./stop-helpers.cjs');
const { life, git } = require('./continue-life.cjs');

test('a hand-back that a crash left unevaluated is evaluated once after --continue', async () => {
  const dir = H.sandbox(), repo = `${dir}/repo`, dataDir = `${dir}/.belay`;
  fs.mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 't'); git(repo, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(`${repo}/a.txt`, 'a\n'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  const made = H.makeSpec(dir, { poll_ms: 300, worktree: repo });
  let pids = [], L = null;
  try {
    const c = spawn(process.execPath, [require.resolve('./continue-life.cjs'), dir, made.runId], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; });
    assert.ok(await H.waitUntil(() => /READY .*\n/.test(out) || c.exitCode !== null, 180000) && c.exitCode === null, `the first life did not get there: ${out}`);
    pids = JSON.parse(/READY (.*)\n/.exec(out)[1]);
    for (const p of pids) { try { process.kill(p); } catch { /* gone with its parent */ } }
    await H.waitForExit(c, 60000);
    const rows = (sql) => H.readStoreCopy(dataDir, (db) => db.prepare(sql).all());
    const task = () => rows("SELECT state, results FROM task WHERE id = 't1' ORDER BY seq DESC LIMIT 1")[0];
    assert.deepStrictEqual({ ...task() }, { state: 'released', results: null });
    process.env.FAKE_ANSWER_DELAY_MS = '1500';
    L = await life(made, dir, ['--continue', '--json'], 1500);
    await H.waitUntil(() => task().state === 'done' || L.run.proc.exitCode !== null, 60000);
    assert.strictEqual(task().state, 'done');
    assert.strictEqual(rows("SELECT seq FROM policy_step WHERE step = 'rerun_eval'").length, 1);
  } finally {
    delete process.env.FAKE_ANSWER_DELAY_MS;
    if (L) { await L.manager.shutdown().catch(() => {}); await H.releaseCore(L.core); if (L.run.proc.exitCode === null) { H.runStopSync(dataDir, made.runId); await H.waitForExit(L.run.proc, 30000); } }
    H.cleanup(dir);
  }
});
