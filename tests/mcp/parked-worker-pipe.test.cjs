'use strict';
require('../helpers/tmp.cjs');
// A run started again with --continue whose earlier process left a worker parked: only this adapter's pipe can bring the worker back, so the
// orchestrator's first call opens it, whatever tool that is. The REAL core and the REAL adapter; no plan, and no worker tool is called.

const test = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor, sleep } = require('../core/helpers.cjs');
const { launch } = require('./rpc.cjs');

const { openCore } = core('index.cjs');
const RUN = 'parked-run';

test('the orchestrator\'s first call opens the worker pipe when the run has a parked worker', { timeout: 90000 }, async (t) => {
  const dir = sandbox();
  const data = `${dir}/data`;
  const owner = await openCore({ dataDir: data, caller: { ...callerFor('orchestrator'), run_id: RUN }, embed: false });
  let orch = null;
  t.after(async () => {
    if (orch) { await orch.close(); orch.kill(); }
    try { await owner.shutdownOwner(); } finally { await owner.close(); cleanup(dir); }
  });
  await owner.run.attach({ adapter_pid: process.pid });
  await owner.worker.write({ id: 'w1', substrate: 'claude-code', state: 'paused', paused_at: Date.now(), paused_by: 'operator:1', session_id: 's1', worktree: dir });
  const fake = require('node:path').join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').replaceAll('\\', '/');
  orch = launch({ role: 'orchestrator', run: RUN, data, fake: false, noEmbed: true, cwd: dir, env: { BELAY_CLAUDE_EXE: fake } });
  await orch.initialize();
  const r = await orch.call('status', {});
  assert.ok(!r.isError, JSON.stringify(r));
  for (let i = 0; i < 300 && !/worker control pipe=/.test(orch.stderr); i++) await sleep(100);
  assert.match(orch.stderr, /worker control pipe=/);
});
