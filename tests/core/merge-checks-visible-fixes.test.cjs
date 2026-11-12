'use strict';
// merge-checks-visible-fixes.test.cjs — the edges of the merge-check record (merge-checks-log.cjs): it fails closed with no receipts, a check once protected stays
// protected, a restatement is not a change, an unlock is a recorded change, a lock belongs to its life, the attach's receipt shares its transaction, and the read
// of the receipts is served by its partial index. Real core and real store; no process is spawned.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const { Store } = core('store.cjs');
const L = core('merge-checks-log.cjs');
const A = { argv: ['node', '--test', 'tests/a.test.cjs'] };
const B = { argv: ['node', '--test', 'tests/b.test.cjs'] };
const lbl = (c) => c.argv.join(' ');

const rigs = [];
async function open(dir, runId) {
  const op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator', { run_id: runId }), embed: false });
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator', { run_id: runId }), embed: false });
  return { op, orch };
}
async function rig(runId, attach) {
  const dir = sandbox();
  const r = { dir, runId, ...(await open(dir, runId)) };
  await r.op.run.attach({ adapter_pid: process.pid, ...attach });
  r.receipts = async () => (await r.op.memory.events({ run_id: runId, kinds: ['merge_checks'] })).events.map((e) => ({ ...JSON.parse(e.message), initial: JSON.parse(e.message).initial === true }));
  r.status = async () => (await r.orch.status.get({})).merge_checks;
  rigs.push(r);
  return r;
}
after(async () => { for (const r of rigs) { await r.orch.close(); await r.op.shutdownOwner(); await r.op.close(); cleanup(r.dir); } });

test('with no receipts the stored list is protected: the orchestrator\'s [] needs a reason, on a store that lost them and on a run launched before receipts', async () => {
  const r = await rig('mc-lost', { merge_checks: [A, B] });
  await r.orch.close(); await r.op.shutdownOwner(); await r.op.close();
  const db = new DatabaseSync(path.join(r.dir, 'data', 'memory.db'));
  db.exec("DELETE FROM memory_event WHERE kind = 'merge_checks'");
  db.close();
  Object.assign(r, await open(r.dir, r.runId));
  assert.deepStrictEqual(await r.receipts(), []);
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [] }), 'E_ARGS');
  assert.deepStrictEqual(JSON.parse((await r.orch.run.get({})).run.merge_checks), [A, B], 'the list stands');
  assert.deepStrictEqual(L.protectedKeys([], [A, B]), new Set([A, B].map(L.keyOf)));
  // the launcher restates the same list on that live run: the statement is the starting point on record, and protects it from then on
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [A, B] });
  const rec = await r.receipts();
  assert.deepStrictEqual([rec.length, rec[0].initial], [1, true]);
  assert.strictEqual((await r.status()).changes, 0);
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A] }), 'E_ARGS');
});

test('the attach\'s receipt shares the run row\'s transaction: a receipt that fails leaves no run row', async () => {
  const dir = sandbox();
  const op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator', { run_id: 'mc-tx' }), embed: false });
  const real = L.record;
  try {
    L.record = () => { throw new Error('receipt failed'); };
    await assert.rejects(op.run.attach({ adapter_pid: process.pid, merge_checks: [A] }), /receipt failed/);
    L.record = real;
    assert.ok(!(await op.run.list()).runs.some((x) => x.id === 'mc-tx'), 'no run row was left by the failed attach');
  } finally { L.record = real; await op.shutdownOwner(); await op.close(); cleanup(dir); }
});

test('a check the spec set stays protected: removed with a reason, re-added, removed again, it asks again', async () => {
  const r = await rig('mc-ever', { merge_checks: [A, B] });
  await r.orch.run.setMergeChecks({ merge_checks: [B], reason: 'a is slow' });
  await r.orch.run.setMergeChecks({ merge_checks: [A, B] }); // re-added: no reason owed
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [B] }), 'E_ARGS');
  await r.orch.run.setMergeChecks({ merge_checks: [B], reason: 'a is still slow' });
  assert.strictEqual((await r.status()).changes, 3);
});

test('a restatement is not a change: the same list, a reorder and [] on a run with none record nothing; a timeout change does', async () => {
  const r = await rig('mc-same', { merge_checks: [A, B] });
  const same = await r.orch.run.setMergeChecks({ merge_checks: [A, B] });
  assert.strictEqual(same.recorded, null);
  const reorder = await r.orch.run.setMergeChecks({ merge_checks: [B, A] });
  assert.strictEqual(reorder.recorded, null);
  assert.deepStrictEqual(reorder.merge_checks, [B, A], 'a reorder is carried out, in the new order');
  assert.deepStrictEqual(JSON.parse((await r.orch.run.get({})).run.merge_checks), [B, A]);
  assert.deepStrictEqual([(await r.receipts()).length, (await r.status()).changes], [1, 0]);
  const slower = await r.orch.run.setMergeChecks({ merge_checks: [{ ...B, timeout_ms: 5000 }, A] });
  assert.ok(slower.recorded && slower.recorded.removed.length === 0);
  assert.strictEqual((await r.status()).changes, 1);
  const none = await rig('mc-empty', {});
  assert.strictEqual((await none.orch.run.setMergeChecks({ merge_checks: [] })).recorded, null);
  assert.deepStrictEqual(await none.receipts(), []);
  assert.ok(!('merge_checks' in await none.orch.status.get({})));
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [{ ...B, timeout_ms: 5000 }, A] }); // the launcher restates it: nothing
  assert.strictEqual((await r.receipts()).length, 2);
});

test('an unlock by relaunch is a recorded operator change; status loses locked, notices and the done note show it', async () => {
  const r = await rig('mc-unlock', { merge_checks: [A], merge_checks_locked: true });
  assert.strictEqual((await r.status()).locked, true);
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [A] }); // the same list, the lock dropped from the spec
  const rec = (await r.receipts()).pop();
  assert.deepStrictEqual([rec.initial, rec.role, rec.lock_change, rec.locked], [false, 'operator', 'removed', false]);
  const st = await r.status();
  assert.ok(!('locked' in st));
  assert.deepStrictEqual([st.changes, st.last_change.lock_change, st.last_change.role], [1, 'removed', 'operator']);
  assert.match(L.doneNote((await r.receipts()).map((e) => L.parse({ message: JSON.stringify(e), written_at: 1 }))).text, /the lock was removed/);
  const NC = require('../../src/cli/notices-checks.cjs');
  const ev = NC.changeEvents((await r.op.memory.events({ run_id: r.runId, kinds: ['merge_checks'] })).events, r.runId)[0];
  assert.match(NC.summaryOf(ev), /UNLOCKED by the operator/);
  await r.orch.run.setMergeChecks({ merge_checks: [A, B] }); // and the orchestrator is no longer refused
});

test('a lock and its changes belong to their life: a new life that states nothing has neither; a live re-attach that omits the key keeps the lock', async () => {
  const r = await rig('mc-life', { merge_checks: [A, B], merge_checks_locked: true });
  await r.op.run.attach({ adapter_pid: process.pid }); // the same live life, nothing stated: the lock stands (fail safe)
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A] }), 'E_PRECONDITION');
  assert.strictEqual((await r.status()).locked, true);
  await r.op.run.end({ exit_reason: 'done' });
  await new Promise((res) => setTimeout(res, 5)); // the next life begins strictly after the end row
  await r.op.run.attach({ adapter_pid: process.pid }); // a fresh life over the ended row, stating nothing
  assert.ok(!('merge_checks' in await r.orch.status.get({})), 'no list, no lock, no count from the earlier life');
  const out = await r.orch.run.setMergeChecks({ merge_checks: [A] });
  assert.strictEqual(out.recorded.removed.length, 0, 'not refused as locked, and nothing here was set by the spec');
  const life = (await r.op.run.list()).runs.find((x) => x.id === r.runId).life_started_at;
  assert.ok(life > 0);
});

test('the receipts are read through a partial index, and a store from before it gains the index on open', () => {
  const d = sandbox();
  try {
    const f = path.join(d, 'memory.db');
    const s = new Store(f, { stamp: true });
    s.db.exec("DROP INDEX IF EXISTS ix_memory_event_merge_checks");
    s.close();
    const s2 = new Store(f, { stamp: true });
    try {
      assert.ok(s2.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ix_memory_event_merge_checks'").get(), 'the open adds it');
      const ins = s2.db.prepare("INSERT INTO memory_event (id, run_id, kind, key, ok, written_at, written_by) VALUES (?, 'r1', 'index_injected', ?, 1, 1, 'harness')");
      s2.db.exec('BEGIN');
      for (let i = 0; i < 20000; i++) ins.run(`me-${i}`, `k${i}`);
      s2.db.exec('COMMIT');
      s2.p("INSERT INTO memory_event(id, run_id, kind, ok, message, written_at, written_by) VALUES ('me-r', 'r1', 'merge_checks', 1, ?, 5, 'operator')").run(JSON.stringify({ old: [], new: [A], role: 'operator', initial: true, locked: false, removed: [] }));
      const plan = s2.db.prepare("EXPLAIN QUERY PLAN SELECT seq, message, written_at FROM memory_event WHERE run_id = ? AND kind = 'merge_checks' AND ok = 1 AND written_at >= ? ORDER BY seq").all('r1', 0).map((x) => x.detail).join(' ');
      assert.match(plan, /ix_memory_event_merge_checks/, plan);
      assert.strictEqual(L.eventsOf({ store: s2 }, 'r1').length, 1);
    } finally { s2.close(); }
  } finally { cleanup(d); }
});
