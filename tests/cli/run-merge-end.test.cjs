'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// run-merge-end.test.cjs — an interactive run that is ended while the checks of a merge run: `belay run` is driven in this process with a
// real store and real git, and the check hangs until it is ended. The run returns with the merge's result in the store.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const H = require('./stop-helpers.cjs');
const { start, withRun } = require('./run-interactive-helpers.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { waitFor } = require('../helpers/wait.cjs');

test('ending a run ends the checks of a merge and keeps the merge\'s row', { timeout: 240000 }, async (t) => withRun(t, async (dir) => {
  const repo = makeRepo(dir), quit = `${dir}/quit.flag`, up = path.join(dir, 'up');
  const r = start(dir, { env: { FAKE_EXIT_FILE: quit }, cwd: repo });
  let core = null, merging = null;
  try {
    await waitFor(() => r.record(), { label: 'the session to start' });
    core = await H.connectOrchestratorCore(r.dataDir, r.runId);
    const task = await core.task.create({ spec: 'write a', acceptance: { commands: [{ argv: [process.execPath, '-e', '0'] }] } });
    const w = (await core.task.worktreeCreate({ task_id: task.id })).worktree;
    write(w.path, 'a.txt', 'a\n');
    commit(w.path, 'add a');
    await core.task.evaluate({ task_id: task.id });
    const hang = { argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(up)}, '1'); setTimeout(() => {}, 600000);`], timeout_ms: 600000 };
    merging = core.integration.merge({ task_ids: [task.id], checks: [hang] }).catch((e) => e);
    await waitFor(() => fs.existsSync(up), { label: 'the check to run' });
  } finally {
    fs.writeFileSync(quit, 'x');
    await r.done.catch(() => {});
    await merging;
    if (core) await H.releaseCore(core);
  }
  const row = H.readStoreCopy(r.dataDir, (db) => db.prepare('SELECT state, passed, checks FROM integration ORDER BY seq DESC LIMIT 1').get());
  assert.deepStrictEqual([row.state, row.passed], ['evaluated', null]);
  assert.ok(JSON.parse(row.checks).every((c) => c.cancelled === true && c.passed === null), row.checks);
}));
