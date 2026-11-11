'use strict';
require('../helpers/tmp.cjs');
// policy-busy-digest.test.cjs — the wait for a busy named worker rides a digest once and never makes one (S1); is found in a step log of more than 500 rows (S2);
// and a task the orchestrator evaluated after the hand-back is the plan's own, while one evaluated with no hand-back is an E1, never silent (S4).
// The REAL core, the step run by the real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const D = require('../../src/run/run-digest.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, wakesOf, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

async function busyReviewer(e) {
  await e.worker('rv');
  const other = await e.orch.task.create({ spec: 'other work', acceptance: PASS });
  await e.orch.task.assign({ task_id: other.id, worker_id: 'rv' });
  return { other };
}

test('a wait is one line on the next digest that a real step carries, shown once per wait, and never a digest of its own', async () => {
  const e = await env('busy-digest');
  try {
    await workDone(e, { review: { worker: 'rv' }, ...REST });
    const { other } = await busyReviewer(e);
    const x = e.exec();
    await x.tick();
    const claim = async () => D.claimDigest({ dataDir: `${e.dir}/data`, runId: 'test-run', rows: await D.listSteps(e.h, 'test-run'), via: 'wait' });
    assert.strictEqual(await claim(), null, 'a wait alone makes no digest, so it can never wake');
    await e.worker('b1');
    await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: { build: { worker: 'b1' } } });
    await x.tick();
    const first = await claim();
    assert.ok(first, 'a digest');
    const waits = first.lines.map((l) => l.text).filter((t) => /waiting for/.test(t));
    assert.strictEqual(waits.length, 1);
    assert.match(waits[0], new RegExp(`^#\\d+ review \\S+: waiting for reviewer rv, busy with ${other.id}, \\d+ min$`));
    await e.worker('b2');
    await e.orch.task.create({ spec: 'write d.txt', acceptance: PASS, policy: { build: { worker: 'b2' } } });
    await x.tick();
    const second = await claim();
    assert.ok(second, 'the next real step has its digest');
    assert.ok(!second.lines.some((l) => /waiting for/.test(l.text)), 'the wait is not shown again');
  } finally { await e.close(); }
});

test('the wait row is found in a step log of more than 500 rows: not claimed every pass, and the hour still ends it', async () => {
  const e = await env('busy-long-log');
  try {
    const store = e.orch.owner.engine.store;
    const ins = store.p("INSERT INTO policy_step(run_id, task_id, step, trigger_table, trigger_id, trigger_seq, policy_rev, outcome, at, finished_at, row_ref) VALUES ('test-run', NULL, 'build', 'task', ?, 0, 1, 'done', 1, 1, 'task:x')");
    store.tx(() => { for (let i = 0; i < 600; i++) ins.run(`filler-${i}`); });
    await workDone(e, { review: { worker: 'rv' }, ...REST });
    await busyReviewer(e);
    const x = e.exec();
    assert.deepStrictEqual((await x.tick()).steps.map((s) => s.outcome), ['skipped']);
    const waits = () => store.p("SELECT seq, at, error FROM policy_step WHERE outcome = 'skipped'").all();
    assert.ok(waits()[0].seq > 500, 'the wait row is past the oldest 500');
    const before = JSON.stringify(waits());
    assert.deepStrictEqual((await x.tick()).steps, [], 'not claimed again');
    assert.strictEqual(JSON.stringify(waits()), before);
    const old = Date.now() - STEPS.WAIT_BUSY_MAX_MS - 60000;
    store.p("UPDATE policy_step SET error = replace(error, substr(error, instr(error, '(since ') + 7, 13), ?) WHERE outcome = 'skipped'").run(String(old));
    assert.deepStrictEqual((await x.tick()).steps.map((s) => s.outcome), ['exception'], 'the bound still ends it');
  } finally { await e.close(); }
});

test('evaluated by the orchestrator after the hand-back, a task is the plan\'s and its review follows', async () => {
  const e = await env('self-eval');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'x', acceptance: PASS, policy: { review: { worker: 'rv' }, ...REST } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'a.txt', 'a\n'); commit(wt.path, 'x');
    await e.worker('rv');
    const w = await e.worker('b1', wt.path);
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'b1' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    const done = await e.orch.task.evaluate({ task_id: t.id });
    assert.strictEqual(done.state, 'done');
    assert.notStrictEqual(done.results.trigger, 'release', 'the orchestrator\'s own evaluation');
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'done']], 'the review follows');
  } finally { await e.close(); }
});

test('evaluated with no hand-back before it, a planned task raises one E1 that says so, never silence', async () => {
  const f = await env('self-eval-none');
  try {
    const repo = makeRepo(f.dir);
    const t = await f.orch.task.create({ spec: 'y', acceptance: PASS, policy: { review: { worker: 'rv' }, ...REST } });
    const wt = (await f.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'b.txt', 'b\n'); commit(wt.path, 'y');
    await f.worker('rv'); await f.worker('b1', wt.path);
    await f.orch.task.assign({ task_id: t.id, worker_id: 'b1' });
    assert.strictEqual((await f.orch.task.evaluate({ task_id: t.id })).state, 'done');
    assert.deepStrictEqual((await f.exec().tick()).steps, [], 'the plan takes no step on it');
    const all = await wakesOf(f); const e1 = all.filter((w) => w.exception === 'E1');
    assert.deepStrictEqual(e1.map((w) => w.field), ['outside_plan']);
    assert.match(PW.wakeOf(e1[0]).text, /Evaluated outside the plan, before any hand-back/);
  } finally { await f.close(); }
});

test('a task re-leased for a round and evaluated by the orchestrator meanwhile is not the plan\'s: no review while the builder edits, and an E1', async () => {
  const e = await env('self-eval-released');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'z', acceptance: PASS, policy: { review: { worker: 'rv' }, ...REST } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(wt.path, 'z.txt', 'z\n'); commit(wt.path, 'z');
    await e.worker('rv');
    const w = await e.worker('b1', wt.path);
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'b1' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await e.orch.task.assign({ task_id: t.id, worker_id: 'b1' }); // a round hands the same task back to its builder: the old hand-back stays on the row
    assert.strictEqual((await e.orch.task.evaluate({ task_id: t.id })).state, 'done');
    assert.deepStrictEqual((await e.exec().tick()).steps, [], 'the builder still holds it: no review');
    assert.deepStrictEqual((await wakesOf(e)).filter((x) => x.exception === 'E1').map((x) => x.field), ['outside_plan']);
  } finally { await e.close(); }
});
