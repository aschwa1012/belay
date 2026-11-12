'use strict';
require('../helpers/tmp.cjs');
// policy-steps-paging.test.cjs — the step log is read whole, not the oldest 500 rows (policy.list's default). A run whose log is past 500
// rows still halts a task on an exception logged later (E8), still wakes on a fix-limit row logged later (E2), still sees a claim
// logged later, and the reader asks the store only for the rows after the newest it holds plus the few that can still change, by seq
// (step-log.cjs). Real core for the first three, a store double for the reader. No sleep.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { createStepLog } = require('../../src/run/step-log.cjs');
const { env, PASS, REST, workDone } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { worker: 'b1' }, ...REST };

// Insert `n` finished filler rows (seq 1..n), the rows of `extra` (by seq) in place of the filler at their seq, straight into the store.
function pad(e, n, extra) {
  const ins = e.orch.owner.engine.store.p('INSERT INTO policy_step(run_id, task_id, step, trigger_table, trigger_id, trigger_seq, outcome, row_ref, error, at, finished_at, claimant_pid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  for (let i = 1; i <= n; i += 1) {
    const x = extra[i];
    if (x) ins.run('test-run', x.task_id, x.step, x.table || 'task', x.trigger_id, x.trigger_seq || 0, x.outcome || 'exception', null, x.error || null, now, x.outcome === 'started' ? null : now, x.pid || null);
    else ins.run('test-run', null, 'pad', 'worker', `pad-${i}`, 0, 'done', 'worker:pad', null, now, now, null);
  }
}

test('an exception logged at row 550 of 600 halts its task and no other', async () => {
  const e = await env('paging-halt');
  try {
    const work = await e.orch.task.create({ spec: 'w', acceptance: PASS, policy: PLAN });
    const other = await e.orch.task.create({ spec: 'o', acceptance: PASS, policy: { build: { worker: 'b2' }, ...REST } });
    await e.worker('b1'); await e.worker('b2');
    pad(e, 600, { 550: { task_id: work.id, step: 'build', trigger_id: work.id, trigger_seq: 0, error: 'E_INTERNAL: the build failed at row 550' } });
    assert.strictEqual(e.raw("SELECT seq FROM policy_step WHERE outcome = 'exception'")[0].seq, 550);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM policy_step')[0].n, 600);
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', other.id, 'done']], 'the halted task takes no step; the unrelated one builds in the same pass');
  } finally { await e.close(); }
});

test('the wakes see an E8 at row 550 and a fix-limit row at row 580 of 600, and a claim at row 580 is not taken again', async () => {
  const e = await env('paging-wakes');
  try {
    const work = await e.orch.task.create({ spec: 'w', acceptance: PASS, policy: PLAN });
    const other = await e.orch.task.create({ spec: 'v', acceptance: PASS, policy: PLAN });
    pad(e, 600, {
      550: { task_id: work.id, step: 'build', trigger_id: work.id, trigger_seq: 0, error: 'E_INTERNAL: the build failed at row 550' },
      580: { task_id: other.id, step: 'fix', trigger_id: other.id, trigger_seq: 0, error: 'E_FIX_ROUNDS: 2 of 2 fix rounds are used' },
    });
    const w = PW.createPolicyWatcher({ core: e.h, runId: 'test-run', enabled: true });
    const wakes = await w.poll({});
    assert.deepStrictEqual(w.active().map((x) => [x.exception, x.task_id]).sort(), [['E2', other.id], ['E8', work.id]].sort());
    assert.strictEqual(wakes.length, 2, 'two exception wakes, no done wake');
    assert.strictEqual(w.snapshot().steps.length, 600, 'the snapshot holds the whole log');
  } finally { await e.close(); }
});

test('a started claim at row 580 of 600 is seen: the pass does not claim that trigger again', async () => {
  const e = await env('paging-claimed');
  try {
    const work = await e.orch.task.create({ spec: 'w', acceptance: PASS, policy: PLAN });
    await e.worker('b1');
    const row = (await e.h.task.list({})).tasks.find((t) => t.id === work.id);
    pad(e, 600, { 580: { task_id: work.id, step: 'build', trigger_id: work.id, trigger_seq: row.seq, outcome: 'started', pid: process.pid } });
    let claims = 0;
    const counted = { ...e.h, policy: { ...e.h.policy, claim: async (a) => { claims += 1; return e.h.policy.claim(a); } } };
    const x = e.exec({ identity: { pid: process.pid, created: 'own' }, aliveBy: async () => true }, counted);
    const out = await x.tick();
    assert.deepStrictEqual(out.steps, []);
    assert.strictEqual(claims, 0, 'the live claim at row 580 holds the trigger: the pass does not even try a second claim');
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM policy_step')[0].n, 600);
  } finally { await e.close(); }
});

test('policy.list { seqs } answers exactly those rows of the run', async () => {
  const e = await env('paging-seqs');
  try {
    pad(e, 10, {});
    assert.deepStrictEqual((await e.h.policy.list({ seqs: [7, 3, 99] })).rows.map((r) => r.seq), [3, 7]);
    assert.deepStrictEqual((await e.h.policy.list({ seqs: [] })).rows, []);
    await assert.rejects(e.h.policy.list({ seqs: ['x'] }), /seqs must be a list/);
  } finally { await e.close(); }
});

// A store double that honours since_seq, limit and seqs, counting calls and the rows each returned.
function double(total, { openAt = new Set() } = {}) {
  const rows = [];
  for (let i = 1; i <= total; i += 1) rows.push({ seq: i, outcome: openAt.has(i) ? 'started' : 'done', error: null });
  const log = [];
  const list = async ({ since_seq = 0, limit = 500, seqs }) => {
    const got = (seqs ? rows.filter((r) => seqs.includes(r.seq)) : rows.filter((r) => r.seq > since_seq).slice(0, limit)).map((r) => ({ ...r }));
    log.push(seqs ? { seqs, n: got.length } : { since_seq, n: got.length });
    return { rows: got };
  };
  return { rows, list, log };
}

test('the reader pages past the 2,000 a call, then asks only after the newest row it holds', async () => {
  const d = double(4500);
  const sl = createStepLog(d.list);
  assert.strictEqual((await sl.read()).length, 4500);
  assert.deepStrictEqual(d.log.map((c) => c.since_seq), [0, 2000, 4000], 'three pages the first time');
  d.log.length = 0;
  d.rows.push({ seq: 4501, outcome: 'done', error: null }, { seq: 4502, outcome: 'done', error: null });
  assert.strictEqual((await sl.read()).length, 4502);
  assert.deepStrictEqual(d.log, [{ since_seq: 4500, n: 2 }], 'one call, for the two new rows only');
});

test('an open row is read again by seq until it settles, and the cost does not grow with the log behind it', async () => {
  for (const total of [600, 5000]) {
    const d = double(total, { openAt: new Set([5]) });
    const sl = createStepLog(d.list);
    await sl.read();
    d.log.length = 0;
    d.rows.push({ seq: total + 1, outcome: 'done', error: null });
    const got = await sl.read();
    assert.strictEqual(got.length, total + 1);
    assert.deepStrictEqual(d.log, [{ since_seq: total, n: 1 }, { seqs: [5], n: 1 }], `${total} rows behind: the new row and the open one, nothing else`);
  }
});

test('a skipped row whose trigger moved on stays open but costs one row a read; a reopened one is seen going back to started and on to done', async () => {
  const d = double(3000);
  d.rows[4] = { seq: 5, outcome: 'skipped', error: 'E_NOT_NOW: the plan or the facts changed' };
  d.rows[2999] = { seq: 3000, outcome: 'skipped', error: 'E_PAUSED: the run was paused' };
  const sl = createStepLog(d.list);
  await sl.read();
  d.log.length = 0;
  d.rows[2999] = { seq: 3000, outcome: 'started', error: null }; // the next claim of its trigger reopens it
  let got = await sl.read();
  assert.strictEqual(got[2999].outcome, 'started');
  assert.deepStrictEqual(d.log, [{ since_seq: 3000, n: 0 }, { seqs: [5, 3000], n: 2 }]);
  d.rows[2999] = { seq: 3000, outcome: 'done', error: null };
  got = await sl.read();
  assert.strictEqual(got[2999].outcome, 'done');
  d.log.length = 0;
  await sl.read();
  assert.deepStrictEqual(d.log, [{ since_seq: 3000, n: 0 }, { seqs: [5], n: 1 }], 'only the row that never reopens is left open');
  const e5 = got[4];
  assert.strictEqual(e5.outcome, 'skipped');
});

test('a failed call throws and leaves the reader as it was; rows that mix numbered and unnumbered are refused', async () => {
  const d = double(10);
  let fail = false;
  const sl = createStepLog(async (a) => { if (fail) throw new Error('store busy'); return d.list(a); });
  await sl.read();
  fail = true;
  await assert.rejects(sl.read(), /store busy/);
  fail = false;
  d.rows.push({ seq: 11, outcome: 'done', error: null });
  assert.strictEqual((await sl.read()).length, 11, 'the next read carries on from the old cursor');
  await assert.rejects(createStepLog(async () => ({ rows: [{ seq: 1, outcome: 'done' }, { outcome: 'done' }] })).read(), /mixed rows/);
});

test('real core: a build claim skipped as no longer due after a hand assign never pins the reader; later reads ask after the newest row and for the open row by seq', async () => {
  const e = await env('paging-pin-real');
  try {
    await e.worker('b1'); await e.worker('b2');
    const a = await e.orch.task.create({ spec: 'a', acceptance: PASS, policy: PLAN });
    const calls = [];
    let n = 0;
    const view = { ...e.h,
      task: { ...e.h.task, list: async (x) => { n += 1; if (n === 2) await e.orch.task.assign({ task_id: a.id, worker_id: 'b1' }); return e.h.task.list(x); } }, // the orchestrator's hand assign lands after the pass's read
      policy: { ...e.h.policy, list: async (x) => { calls.push(x); return e.h.policy.list(x); } } };
    const x = e.exec({}, view);
    const t1 = await x.tick();
    assert.deepStrictEqual(t1.steps.map((s) => [s.step, s.outcome]), [['build', 'skipped']]);
    const row = e.raw('SELECT seq, error, trigger_seq FROM policy_step WHERE seq = 1')[0];
    assert.match(row.error, /^E_NOT_NOW/);
    assert.ok(e.raw('SELECT MAX(seq) AS s FROM task WHERE id = ?', a.id)[0].s > row.trigger_seq, 'the task moved on: that trigger is never due again, the row never reopens');
    pad(e, 60, {}); // rows after the skipped one (seqs 2 to 61)
    const newest = e.raw('SELECT MAX(seq) AS s FROM policy_step')[0].s;
    await x.tick();
    calls.length = 0;
    for (let k = 0; k < 5; k += 1) await x.tick();
    assert.ok(calls.length >= 5);
    assert.ok(!calls.slice(-2).some((c) => c.seqs), 'once the task is seen at a later version the skipped row is final: no by-seq read is left');
    assert.ok(calls.every((c) => (c.seqs ? c.seqs.length === 1 && c.seqs[0] === 1 : c.since_seq >= newest)), `every later read starts after the newest row or names the open row: ${JSON.stringify(calls.slice(0, 4))}`);
  } finally { await e.close(); }
});

// A run that is done on its rows (its one planned work task done, the plan merging and reviewing nothing), under 600 rows of log.
async function doneRun(label, withClaim) {
  const e = await env(label);
  try {
  const { work, tree } = await workDone(e, { review: { worker: 'judge' }, ...REST });
  const review = await e.orch.task.create({ spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
  const judge = await e.worker('judge', tree);
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: 'judge' });
  await judge.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await e.h.task.evaluate({ task_id: review.id, worktree: tree, trigger: 'release' });
  assert.deepStrictEqual((await e.exec().tick()).steps.map((s) => [s.step, s.outcome]), [['integrate', 'done']]);
  const row = (await e.h.task.list({})).tasks.find((t) => t.id === work.id);
  pad(e, 600, withClaim ? { 580: { task_id: work.id, step: 'integrate', trigger_id: work.id, trigger_seq: row.seq, outcome: 'started' } } : {});
  return e;
  } catch (err) { // a failed call here must not leave the environment open: nothing else holds it and the process would never exit
    try { await e.close(); } catch (_) { /* keep the first error */ }
    throw err;
  }
}

test('a done run under 600 rows sends its done wake; a started claim at row 580 holds it back', async () => {
  const quiet = await doneRun('paging-done', false);
  try {
    const w = PW.createPolicyWatcher({ core: quiet.h, runId: 'test-run', enabled: true });
    const got = await w.poll({}); assert.deepStrictEqual(got.map((k) => k.event), ['policy_done'], 'nothing is left to do: the one done wake');
  } finally { await quiet.close(); }
  const busy = await doneRun('paging-done-claimed', true);
  try {
    const w = PW.createPolicyWatcher({ core: busy.h, runId: 'test-run', enabled: true });
    assert.deepStrictEqual((await w.poll({})).map((k) => k.event), [], 'a step is in flight at row 580: not done');
    assert.ok(w.snapshot().steps.some((x) => x.seq > 580 && x.step === 'integrate' && x.outcome === 'started'), 'the snapshot holds the claim past the 500th row');
  } finally { await busy.close(); }
});

test('a skipped row policy.list marks final leaves the open set; a started row never does; an unmarked skip stays', async () => {
  const d = double(3000);
  d.rows[4] = { seq: 5, outcome: 'skipped', error: 'E_NOT_NOW: moved', final: false };
  d.rows[5] = { seq: 6, outcome: 'skipped', error: 'E_PAUSED: paused', final: false };
  d.rows[6] = { seq: 7, outcome: 'started', error: null };
  const sl = createStepLog(d.list);
  await sl.read();
  d.rows[4] = { ...d.rows[4], final: true }; // the store now says no claim can reopen row 5
  d.log.length = 0;
  await sl.read();
  d.log.length = 0;
  await sl.read();
  assert.deepStrictEqual(d.log[1].seqs, [6, 7], 'row 5 is final; row 6 (unmarked) and the started row 7 stay open');
});
