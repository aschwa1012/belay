'use strict';
// methods-memory-status-mutation.test.cjs — claims of methods-memory-status.cjs that a mutation run showed no
// other test pins down: the argument guards by name, and an unknown id changing nothing.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const { Engine } = core('engine.cjs');

let dir, store, E;
const call = (method, caller, args = {}) => E.handle(method, { caller, ...args });
const total = () => store.p('SELECT COUNT(*) AS n FROM memory_entries').get().n;

before(() => {
  dir = sandbox();
  store = new Store(`${dir}/memory.db`, { stamp: true });
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
});
after(() => { store.close(); cleanup(dir); });

test('setStatus names the field of a bad id or status, and an unknown id is E_NOT_FOUND for every status', async () => {
  const orch = callerFor('orchestrator');
  for (const id of ['', 5, null, undefined, {}]) {
    await assert.rejects(call('memory.setStatus', orch, { id, status: 'unverified' }), (e) => { assert.strictEqual(e.code, 'E_ARGS', String(id)); assert.strictEqual(e.detail.field, 'id'); return true; });
  }
  for (const status of ['bogus', undefined, 'VERIFIED']) {
    const real = await call('memory.store', orch, { text: `row for ${status}`, embed: false });
    await assert.rejects(call('memory.setStatus', orch, { id: real.id, status }), (e) => {
      assert.strictEqual(e.code, 'E_ARGS');
      assert.strictEqual(e.detail.field, 'status');
      assert.strictEqual(e.detail.value, status);
      assert.match(e.message, /unverified, verified, refuted/);
      return true;
    });
  }
  const before = total();
  for (const status of ['unverified', 'verified', 'refuted']) {
    await assert.rejects(call('memory.setStatus', orch, { id: 'no-such-row', status, receipt: 'commit:abc1234' }), (e) => {
      assert.strictEqual(e.code, 'E_NOT_FOUND', status);
      assert.deepStrictEqual(e.detail, { id: 'no-such-row' });
      assert.match(e.message, /no memory row no-such-row/);
      return true;
    });
  }
  // the row is looked up before the receipt is judged, so a missing row with a bad receipt is still not found
  await assert.rejects(call('memory.setStatus', orch, { id: 'no-such-row', status: 'verified', receipt: 'hunch:feels right' }), (e) => e.code === 'E_NOT_FOUND');
  assert.strictEqual(total(), before);
});
