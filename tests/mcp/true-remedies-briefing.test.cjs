'use strict';
require('../helpers/tmp.cjs');
// The refusal of a worker's lease-history read says a worker reads one task with briefing (task_id). Through the real worker adapter: the call returns that task, one the worker does not hold.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');

test('a worker reads another task by id with briefing, through the adapter', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-briefing-')).split('\\').join('/');
  const data = `${dir}/data`;
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  const task = await orch.task.create({ spec: 'SOME OTHER TASK SPEC, not leased to this worker' });
  await orch.worker.write({ id: 'lister', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-l', last_event_at: Date.now(), worktree: dir });
  await orch.shutdownOwner(); await orch.close();
  const a = launch({ role: 'worker', run: 'live-1', data, workerId: 'lister', fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  const r = await a.call('briefing', { task_id: task.id }, 60000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  assert.ok(JSON.stringify(r.structuredContent).includes(task.id), 'the answer is about that task');
  assert.ok(JSON.stringify(r.structuredContent).includes('SOME OTHER TASK SPEC'), 'and carries its spec');
});
