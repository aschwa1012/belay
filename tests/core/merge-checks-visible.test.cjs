'use strict';
// merge-checks-visible.test.cjs — a change to a run's merge checks is a recorded, visible fact (src/core/merge-checks-log.cjs): the orchestrator may change or
// clear the list the spec gave, with a reason when it removes a check the spec or the operator set; a run launched with merge_checks_locked refuses the
// orchestrator and still records the operator's change. Real core, real store; no process is spawned.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const A = { argv: ['node', '--test', 'tests/a.test.cjs'] };
const B = { argv: ['node', '--test', 'tests/b.test.cjs'] };
const C = { argv: ['node', '--test', 'tests/c.test.cjs'] };
const lbl = (c) => c.argv.join(' ');

const rigs = [];
async function rig(runId, attach) {
  const dir = sandbox();
  const caller = (role) => callerFor(role, { run_id: runId });
  const op = await openCore({ dataDir: `${dir}/data`, caller: caller('operator'), embed: false });
  await op.run.attach({ adapter_pid: process.pid, ...attach });
  const orch = await openCore({ dataDir: `${dir}/data`, caller: caller('orchestrator'), embed: false });
  const r = { dir, op, orch, async receipts() { return (await op.memory.events({ run_id: runId, kinds: ['merge_checks'] })).events.map((e) => ({ ...JSON.parse(e.message), initial: JSON.parse(e.message).initial === true, id: e.id, written_by: e.written_by })); } };
  rigs.push(r);
  return r;
}
after(async () => {
  for (const r of rigs) { await r.orch.close(); await r.op.shutdownOwner(); await r.op.close(); cleanup(r.dir); }
});

test('a run that never had merge checks reads as it always did: no receipt, no status field', async () => {
  const r = await rig('mc-none', {});
  assert.deepStrictEqual(await r.receipts(), []);
  assert.ok(!('merge_checks' in await r.orch.status.get({})));
});

test('the launch states the list: one initial receipt, no change counted, and status shows the checks', async () => {
  const r = await rig('mc-launch', { merge_checks: [A, B] });
  const rec = await r.receipts();
  assert.strictEqual(rec.length, 1);
  assert.strictEqual(rec[0].initial, true);
  assert.strictEqual(rec[0].role, 'operator');
  const st = (await r.orch.status.get({})).merge_checks;
  assert.deepStrictEqual([st.current, st.changes], [[lbl(A), lbl(B)], 0]);
  assert.ok(!('last_change' in st) && !('locked' in st));
});

test('the orchestrator removes a spec-set check: refused without a reason with the list unchanged, done with one, and recorded', async () => {
  const r = await rig('mc-remove', { merge_checks: [A, B] });
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A] }), 'E_ARGS');
  await assert.rejects(r.orch.run.setMergeChecks({ merge_checks: [A] }), /reason/);
  assert.strictEqual((await r.receipts()).length, 1, 'a refusal records nothing');
  assert.deepStrictEqual(JSON.parse((await r.orch.run.get({})).run.merge_checks), [A, B], 'the list stands');
  const out = await r.orch.run.setMergeChecks({ merge_checks: [A], reason: 'b.test.cjs is retired' });
  assert.deepStrictEqual(out.merge_checks, [A]);
  assert.deepStrictEqual(out.replaced, [A, B]);
  assert.deepStrictEqual(out.recorded.removed, [lbl(B)]);
  const rec = (await r.receipts()).pop();
  assert.deepStrictEqual([rec.old, rec.new, rec.role, rec.reason, rec.initial], [[A, B], [A], 'orchestrator', 'b.test.cjs is retired', false]);
  assert.match(rec.by, /orchestrator/);
  const st = (await r.orch.status.get({})).merge_checks;
  assert.strictEqual(st.changes, 1);
  assert.deepStrictEqual([st.last_change.role, st.last_change.removed, st.last_change.reason], ['orchestrator', 1, 'b.test.cjs is retired']);
  assert.deepStrictEqual(st.current, [lbl(A)]);
});

test('clearing the list is a removal and needs a reason too; adding a check needs none, and the orchestrator\'s own addition goes without one', async () => {
  const r = await rig('mc-clear', { merge_checks: [A] });
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [] }), 'E_ARGS');
  const add = await r.orch.run.setMergeChecks({ merge_checks: [A, C] });
  assert.deepStrictEqual(add.recorded.removed, []);
  const own = await r.orch.run.setMergeChecks({ merge_checks: [A] }); // C was the orchestrator's: no reason owed
  assert.deepStrictEqual(own.merge_checks, [A]);
  await r.orch.run.setMergeChecks({ merge_checks: [], reason: 'nothing here needs a merge check' });
  const st = (await r.orch.status.get({})).merge_checks;
  assert.deepStrictEqual([st.changes, st.current], [3, []]);
  const rec = await r.receipts();
  assert.deepStrictEqual(rec.map((e) => e.removed.length), [0, 0, 1, 1]);
});

test('an operator\'s own change needs no reason and protects its new list', async () => {
  const r = await rig('mc-op', { merge_checks: [A] });
  await r.op.run.setMergeChecks({ merge_checks: [A, B] });
  const rec = (await r.receipts()).pop();
  assert.deepStrictEqual([rec.role, rec.initial], ['operator', false]);
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A] }), 'E_ARGS'); // B is the operator's now
});

test('a locked run refuses the orchestrator, naming the operator, and keeps the checks; the operator\'s change is carried out and recorded', async () => {
  const r = await rig('mc-locked', { merge_checks: [A, B], merge_checks_locked: true });
  const e = await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A], reason: 'x' }), 'E_PRECONDITION');
  assert.match(e.message, /locked/);
  assert.match(e.message, /operator/);
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [A, B, C] }), 'E_PRECONDITION'); // an addition is refused too
  assert.deepStrictEqual(JSON.parse((await r.orch.run.get({})).run.merge_checks), [A, B]);
  assert.strictEqual((await r.receipts()).length, 1);
  assert.strictEqual((await r.orch.status.get({})).merge_checks.locked, true);
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [B], merge_checks_locked: true }); // the launcher states another list
  const rec = (await r.receipts()).pop();
  assert.deepStrictEqual([rec.role, rec.initial, rec.locked, rec.new], ['operator', false, true, [B]]);
  assert.deepStrictEqual(rec.removed, [lbl(A)]);
  assert.strictEqual((await r.orch.status.get({})).merge_checks.changes, 1);
});

test('merge_checks_locked needs merge_checks, and a boolean', async () => {
  const dir = sandbox();
  const op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator', { run_id: 'mc-bad' }), embed: false });
  try {
    await rejectsCode(op.run.attach({ adapter_pid: process.pid, merge_checks_locked: true }), 'E_ARGS');
    await rejectsCode(op.run.attach({ adapter_pid: process.pid, merge_checks: [A], merge_checks_locked: 'yes' }), 'E_ARGS');
  } finally { await op.shutdownOwner(); await op.close(); cleanup(dir); }
});

test('a relaunch that states the same list writes nothing; one that states another is the operator\'s recorded change', async () => {
  const r = await rig('mc-relaunch', { merge_checks: [A] });
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [A] });
  assert.strictEqual((await r.receipts()).length, 1);
  await r.op.run.attach({ adapter_pid: process.pid, merge_checks: [A, B] });
  const rec = await r.receipts();
  assert.strictEqual(rec.length, 2);
  assert.deepStrictEqual([rec[1].initial, rec[1].role, rec[1].new], [false, 'operator', [A, B]]);
});

test('check_only runs every refusal and writes nothing', async () => {
  const r = await rig('mc-check', { merge_checks: [A] });
  await rejectsCode(r.orch.run.setMergeChecks({ merge_checks: [], check_only: true }), 'E_ARGS');
  const ok = await r.orch.run.setMergeChecks({ merge_checks: [A, B], check_only: true });
  assert.strictEqual(ok.check_only, true);
  assert.strictEqual((await r.receipts()).length, 1);
  assert.deepStrictEqual(JSON.parse((await r.orch.run.get({})).run.merge_checks), [A]);
});
