'use strict';
// A task whose dependency was cancelled can never be assigned, and depends_on cannot change on an existing task: the refusal and the
// blocked line both name the exit that works (cancel the task and create it again without the dependency). Real core, sandbox store.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const BG = require('../../src/run/build-gate.cjs');

const { openCore } = core('index.cjs');
let dir, orch;
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  await orch.worker.write({ id: 'b-1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-b-1', last_event_at: Date.now() });
});
after(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });

test('assigning a task whose dependency was cancelled names the exit that works, and that exit works', async () => {
  const dep = await orch.task.create({ spec: 'dep', acceptance: PASS });
  const t = await orch.task.create({ spec: 'work', acceptance: PASS, depends_on: [dep.id] });
  await orch.task.cancel({ task_id: dep.id });
  await assert.rejects(orch.task.assign({ task_id: t.id, worker_id: 'b-1' }), (e) => {
    assert.strictEqual(e.code, 'E_DEPENDENCY_OPEN');
    assert.match(e.message, /was cancelled and never becomes done; cancel task .* \(task_cancel\) and create it again without /);
    assert.doesNotMatch(e.message, /assign this task again once/);
    return true;
  });
  await orch.task.cancel({ task_id: t.id });
  const again = await orch.task.create({ spec: 'work', acceptance: PASS });
  await orch.task.assign({ task_id: again.id, worker_id: 'b-1' });
});

test('the blocked line of an open fix says who assigns it under its plan', () => {
  const x = { id: 'f1', repairs: 't1', state: 'open' };
  assert.match(BG.buildBlock(x, { review: {} }, { built: new Map(), byId: new Map() }).text, /its plan has no fix step: the orchestrator assigns it \(task_assign\)/);
  assert.match(BG.buildBlock(x, null, { built: new Map(), byId: new Map() }).text, /task_assign/);
  assert.match(BG.buildBlock(x, { fix: 'builder' }, { built: new Map(), byId: new Map() }).text, /the step that made it assigns its builder/);
});

test('the blocked line for a cancelled dependency names no depends_on amend', () => {
  const b = BG.depBlock('d1', { byId: new Map([['d1', { id: 'd1', state: 'cancelled' }]]) });
  assert.strictEqual(b.code, 'dep_cancelled');
  assert.match(b.text, /cancel this task and create it again without d1/);
  assert.doesNotMatch(b.text, /amend/);
});
