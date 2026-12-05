'use strict';
// turn-error-store.test.cjs — the worker row's `turn_error` column: a store from before it gains the column on open, the value
// round-trips as an object, a row that omits it keeps it and an explicit null clears it, and status shows it on the worker.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { Store } = core('store.cjs');

test('an older store gains the turn_error column on open and keeps its worker rows', () => {
  const d = sandbox();
  try {
    const f = path.join(d, 'memory.db');
    const mod = path.join(d, 'base-schema.cjs');
    fs.writeFileSync(mod, fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'v0.1.0', 'src', 'core', 'schema.cjs'), 'utf8'));
    const db = new DatabaseSync(f);
    require(mod).ensureSchema(db);
    const has = () => db.prepare('PRAGMA table_info(worker)').all().some((c) => c.name === 'turn_error');
    assert.ok(!has(), 'the old schema has no turn_error');
    db.prepare("INSERT INTO worker(id, run_id, substrate, state, written_at, written_by) VALUES ('old-w', 'r0', 'claude-code', 'running', 1, 'orchestrator')").run();
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '2')").run();
    db.close();
    const s = new Store(f, { stamp: true });
    try {
      assert.ok(s.db.prepare('PRAGMA table_info(worker)').all().some((c) => c.name === 'turn_error'), 'the column exists after open');
      const old = s.p("SELECT id, turn_error FROM worker WHERE id = 'old-w'").get();
      assert.strictEqual(old.id, 'old-w');
      assert.strictEqual(old.turn_error, null, 'an old row reads null');
    } finally { s.close(); }
  } finally { cleanup(d); }
});

test('turn_error round-trips as an object, an omitted field is kept and an explicit null clears it; status shows it only while set', async () => {
  const dir = sandbox();
  let c = null;
  try {
    c = await require('../../src/core/index.cjs').openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
    await c.run.attach({ adapter_pid: process.pid });
    const base = { id: 'w-te', substrate: 'claude-code', pid: process.pid, state: 'running', turns: 1, mid_turn: 0 };
    const shown = async () => (await c.status.get({})).workers.find((w) => w.id === 'w-te');
    await c.worker.write(base);
    assert.strictEqual((await c.worker.get({ worker_id: 'w-te' })).turn_error, null);
    assert.ok(!('turn_error' in await shown()), 'a clean worker shows no turn_error');
    const set = await c.worker.write({ ...base, turn_error: { turn: 1, subtype: 'error_during_execution' } });
    assert.deepStrictEqual(set.turn_error, { turn: 1, subtype: 'error_during_execution' });
    assert.deepStrictEqual((await shown()).turn_error, { turn: 1, subtype: 'error_during_execution' });
    const kept = await c.worker.write({ id: 'w-te', state: 'running' }); // omits the field: the merge keeps it
    assert.deepStrictEqual(kept.turn_error, { turn: 1, subtype: 'error_during_execution' });
    const cleared = await c.worker.write({ id: 'w-te', state: 'running', turn_error: null });
    assert.strictEqual(cleared.turn_error, null);
    assert.ok(!('turn_error' in await shown()), 'cleared: status shows none');
  } finally {
    if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } try { await c.close(); } catch { /* best effort */ } }
    cleanup(dir);
  }
});
