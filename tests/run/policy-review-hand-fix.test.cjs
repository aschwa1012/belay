'use strict';
require('../helpers/tmp.cjs');
// A fix the orchestrator makes by hand (task.create with `repairs`, no plan, no answer) gets no review from the plan. The work must then read pending
// with the fact `unreviewed_fix`, never held with the earlier reviewer's id; the plan does not merge work plus fix; the orchestrator is woken by an E1 under
// the work; reviewing the fix (or merging by hand) stays the orchestrator's. REAL core, REAL plan executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, makeRepo } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { env, workDone, tasksNow, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const RUN = 'test-run';
const HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);
const merged = (s) => s.integrations.filter((i) => i.run_id === RUN).flatMap((i) => (i.merged || []).map((m) => m.task_id));

async function judge(e, review, result = HOLDS) {
  const w = await e.worker('rv');
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}
async function handFix(e, work) {
  const F = await e.orch.task.create({ spec: 'hand fix: add f.txt', repairs: work.id, tree_of: work.id, acceptance: PASS });
  const a = await e.orch.task.assign({ task_id: F.id, worker_id: 'builder-1' });
  const wt = ((await e.h.task.get({ task_id: F.id })).task || {}).worktree || (await e.h.task.get({ task_id: F.id })).worktree;
  write(wt.path, 'f.txt', 'f\n'); commit(wt.path, 'hand fix');
  await (await e.worker('builder-1')).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
  return F;
}
async function start(label) {
  const e = await env(label);
  const repo = makeRepo(e.dir); await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const { work: X } = await workDone(e, PLAN, { repo });
  await e.worker('rv');
  const x = e.exec();
  const R1 = (await x.tick()).steps.find((s) => s.step === 'review').row_ref.replace('task:', '');
  return { e, x, X, R1 };
}
const view = async (e, id) => (await snap(e)).tasks.find((t) => t.id === id);

for (const [label, before] of [['made after the review held, before the merge', false], ['done while the review is still pending', true]]) {
  test(`hand fix ${label}: the work reads pending with the fix named, E1 wakes, the plan merges nothing`, async () => {
    const { e, x, X, R1 } = await start('hf-' + (before ? 'a' : 'b'));
    try {
      let F;
      if (before) { F = await handFix(e, X); await judge(e, R1); } else { await judge(e, R1); F = await handFix(e, X); }
      const rv = (await view(e, X.id)).review;
      assert.strictEqual(rv.state, 'pending', 'the earlier hold does not cover the fix');
      assert.strictEqual(rv.unreviewed_fix, F.id);
      assert.strictEqual((await view(e, F.id)).review.unreviewed_fix, F.id, 'the fix reads the same');
      const ex = PW.derive(await snap(e)).filter((w) => w.exception === 'E1' && w.field === 're_review');
      assert.strictEqual(ex.length, 1);
      assert.strictEqual(ex[0].task_id, X.id, 'filed under the work');
      assert.strictEqual(ex[0].trigger.id, F.id);
      const text = PW.textOf(ex[0]);
      assert.ok(/Unreviewed fix: review it \(depends_on it\) or merge\./.test(text), text);
      assert.ok(Buffer.byteLength(text) <= 206, `${Buffer.byteLength(text)} bytes (221 less the 15-byte ref a claimed wake carries: the remedy is never cut)`);
      assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'the plan does not merge work plus an unreviewed fix');
      assert.deepStrictEqual(merged(await snap(e)), []);
      assert.strictEqual(doneOf(await snap(e), PW.derive(await snap(e))), null, 'the run is not done: the fix has no review');
    } finally { await e.close(); }
  });
}

test('hand fix: reviewing the fix by hand clears the exception, the work holds, and the plan merges work plus fix', async () => {
  const { e, x, X, R1 } = await start('hf-rv');
  try {
    await judge(e, R1);
    const F = await handFix(e, X);
    const R2 = await e.orch.task.create({ spec: 'review the hand fix', depends_on: [F.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv' });
    await judge(e, R2.id);
    const rv = (await view(e, X.id)).review;
    assert.strictEqual(rv.state, 'holds');
    assert.strictEqual(rv.unreviewed_fix, undefined);
    assert.deepStrictEqual(PW.derive(await snap(e)).filter((w) => w.field === 're_review'), []);
    assert.ok(names(await x.tick()).includes('integrate:done'));
    assert.deepStrictEqual(merged(await snap(e)).sort(), [X.id, F.id].sort());
  } finally { await e.close(); }
});

test('a fix a plan step wrote, or a conflict fix, with no answer and no review yet is not an unreviewed hand fix (the plan reviews it)', () => {
  const RS = require('../../src/core/review-state.cjs');
  const W = { id: 'W', state: 'done', run_id: 'r', depends_on: [] };
  const R1 = { id: 'R1', state: 'done', acceptance: { verdict: true }, depends_on: ['W'], run_id: 'r', results: { evaluated_at: 10, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  const mk = (extra, cf, pm) => {
    const F = { id: 'F', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r', ...extra };
    const ix = { byId: new Map([W, R1, F].map((t) => [t.id, t])), born: new Map([['W', { s: 0, at: 0 }], ['R1', { s: 1, at: 5 }], ['F', { s: 2, at: 20 }]]), rootOf: (t) => t.repairs || t.id, reviewsOf: new Map([['W', [R1]]]), fixesOf: new Map([['W', [F]]]), caps: new Map(), notice: new Map(), conflictIds: new Set(cf ? ['F'] : []), policyMade: new Set(pm ? ['F'] : []) };
    return RS.ofTask(W, ix);
  };
  assert.strictEqual(mk({}).unreviewed_fix, 'F');
  assert.strictEqual(mk({}).state, 'pending');
  assert.strictEqual(mk({}, false, true).unreviewed_fix, undefined, 'a fix whose first row a policy step wrote');
  assert.strictEqual(mk({ acted_by: 'policy' }).unreviewed_fix, 'F', 'the current rows acted_by says nothing: only the first row does');
  assert.strictEqual(mk({}, true).unreviewed_fix, undefined);
  assert.strictEqual(mk({ state: 'open' }).unreviewed_fix, undefined, 'a fix still being worked is not done');
  assert.strictEqual(mk({ state: 'cancelled' }).unreviewed_fix, undefined);
  assert.strictEqual(mk({ answers: ['R0'] }).unreviewed_fix, undefined, 'a fix that answers a refutation is the plan\'s to re-review');
  // A newer fix with a review of its own covers the chain up to it.
  const F2 = { id: 'F2', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r' };
  const R2 = { id: 'R2', state: 'done', acceptance: { verdict: true }, depends_on: ['F2'], run_id: 'r', results: { evaluated_at: 40, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  const F1 = { id: 'F1', state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'r' };
  const ix = { byId: new Map([W, R1, F1, F2, R2].map((t) => [t.id, t])), born: new Map([['W', { s: 0, at: 0 }], ['R1', { s: 1, at: 5 }], ['F1', { s: 2, at: 20 }], ['F2', { s: 3, at: 30 }], ['R2', { s: 4, at: 35 }]]), rootOf: (t) => t.repairs || t.id, reviewsOf: new Map([['W', [R1]], ['F2', [R2]]]), fixesOf: new Map([['W', [F1, F2]]]), caps: new Map(), notice: new Map() };
  assert.strictEqual(RS.ofTask(W, ix).unreviewed_fix, undefined);
});

test('hand fix: a merge by hand is not refused, and the done record names the fix instead of counting it reviewed', async () => {
  const { e, x, X, R1 } = await start('hf-merge');
  try {
    await judge(e, R1);
    const F = await handFix(e, X);
    await e.orch.integration.merge({ task_ids: [X.id, F.id], into: `belay/integrate/${RUN}` });
    await x.tick();
    const s = await snap(e);
    const d = doneOf(s, PW.derive(s));
    assert.ok(d, 'done: the orchestrator chose to merge it');
    assert.ok(/Unreviewed fix 1\./.test(d.text), d.text);
    assert.deepStrictEqual(d.summary.unreviewed_fixes, [F.id]);
    assert.ok(Buffer.byteLength(d.text) <= 206, `${Buffer.byteLength(d.text)} bytes`);
  } finally { await e.close(); }
});
