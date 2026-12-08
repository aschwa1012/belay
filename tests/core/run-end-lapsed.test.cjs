'use strict';
// run.endLapsed: the start of a run records the end of earlier runs whose processes are proven gone, and only those.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, deadPid } = require('./helpers.cjs');

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');
const rows = core('rows.cjs');
const ID = core('proc-identity.cjs');

let dir, store, E;
const op = (run) => ({ role: 'operator', run_id: run, pid: process.pid });
const call = (method, args, caller) => E.handle(method, { caller, ...args });
const attach = (run, pid, created = null) => call('run.attach', { adapter_pid: pid, adapter_pid_created: created }, op(run));

before(() => {
  dir = sandbox();
  store = new Store(`${dir}/memory.db`);
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
});
after(() => { store.close(); cleanup(dir); });

test('a run whose process is gone is ended at the next start, with its workers, and says it was recorded later', async () => {
  await attach('gone-run', deadPid());
  await call('worker.write', { id: 'gone-w', substrate: 'codex', pid: null, state: 'idle' }, { role: 'orchestrator', run_id: 'gone-run', pid: process.pid });
  const r = await call('run.endLapsed', {}, op('starter'));
  assert.deepStrictEqual(r.ended.map((e) => e.run_id), ['gone-run']);
  const row = rows.current(store, 'run', 'gone-run');
  assert.ok(row.ended_at != null);
  assert.match(row.exit_reason, /end recorded at/);
  assert.strictEqual(rows.current(store, 'worker', 'gone-w').state, 'dead');
  assert.deepStrictEqual((await call('run.endLapsed', {}, op('starter'))).ended, [], 'nothing left to end');
});

test('a run whose process is alive is not ended; a reused pid (other creation time) does not keep a dead run alive', async () => {
  const real = ID.processSnapshot;
  const t0 = 1700000000000;
  await attach('live-run', process.pid, t0);
  await attach('reused-run', process.pid, t0 + 5000);
  await attach('unproven-run', process.pid, null);
  ID.processSnapshot = async () => new Map([[process.pid, { ppid: 1, created: t0, image: 'node.exe' }]]);
  let r;
  try { r = await call('run.endLapsed', {}, op('starter')); } finally { ID.processSnapshot = real; }
  assert.deepStrictEqual(r.ended.map((e) => e.run_id), ['reused-run']);
  assert.strictEqual(rows.current(store, 'run', 'live-run').ended_at, null);
  assert.strictEqual(rows.current(store, 'run', 'unproven-run').ended_at, null, 'no creation time to compare: left alone');
});
