'use strict';
require('../helpers/tmp.cjs');
// A second review the orchestrator made of work under a plan is a review that "must all hold before it is held or merged" (the notice
// task.create gives). A fix landing, by hand or by the plan, must not drop it: the work reads pending with the review named, the plan's
// integrate waits, and the merge happens once it answers holds, or at once when it is cancelled. REAL core, REAL plan executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const RUN = 'test-run';
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);
const mergedIds = (s) => s.integrations.filter((i) => i.run_id === RUN).flatMap((i) => (i.merged || []).map((m) => m.task_id));

async function judge(e, review, result, who) {
  const w = await e.worker(who);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, who);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}
const finishFix = async (e, F, file) => {
  write(F.worktree.path, file, 'f\n'); commit(F.worktree.path, 'fix');
  await (await e.worker(F.lease.holder)).lease.release({ lease_id: F.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
};
const reviewOfFix = async (e, F) => (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F.id));
const viewOf = async (e, id) => (await snap(e)).tasks.find((t) => t.id === id);

// The work, its plan's review R1 (judged by `rv`) and a second review R2 by hand (assigned to `rv2`), R1 refuted. `hand`: the orchestrator
// makes the fix itself (the plan assigns it); else the plan makes it. R2 is made before (A) or after (C) the fix exists.
async function setup(label, { hand, r2After }) {
  const e = await env(label);
  const { work: X } = await workDone(e, PLAN);
  await e.worker('rv'); await e.worker('rv2');
  const x = e.exec();
  const R1 = (await x.tick()).steps.find((s) => s.step === 'review').row_ref.replace('task:', '');
  const makeR2 = async () => { const r = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } }); await e.orch.task.assign({ task_id: r.id, worker_id: 'rv2' }); return r; };
  let R2 = r2After ? null : await makeR2();
  await judge(e, R1, REFUTED, 'rv');
  if (hand) await e.orch.task.fixFromReview({ review_id: R1 });
  await x.tick();
  if (r2After) R2 = await makeR2();
  const F = (await snap(e)).tasks.find((t) => t.repairs === X.id);
  assert.ok(F && F.lease, 'the fix is leased to a builder');
  await finishFix(e, F, 'fix.txt');
  await x.tick();
  const R3 = await reviewOfFix(e, F);
  assert.ok(R3 && R3.lease, 'the fix is re-reviewed');
  await judge(e, R3.id, HOLDS, R3.lease.holder);
  return { e, x, X, F, R2, R3 };
}

for (const [label, opts] of [['hand fix goes past a pending second review', { hand: true, r2After: false }], ['second review made by hand while a plan-made fix is worked', { hand: false, r2After: true }]]) {
  test(`${label}: the work waits for it, and merges once it holds`, async () => {
    const { e, x, X, F, R2 } = await setup('sr-' + (opts.hand ? 'a' : 'c'), opts);
    try {
      const v = (await viewOf(e, X.id)).review;
      assert.strictEqual(v.state, 'pending', 'R3 holds on the fix, but R2 has not answered');
      assert.deepStrictEqual(v.panel.pending, [R2.id], 'the wait names the review');
      assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'the plan does not integrate while R2 is out');
      assert.deepStrictEqual(mergedIds(await snap(e)), []);
      assert.deepStrictEqual(PW.derive(await snap(e)).map((w) => w.exception), [], 'a review in flight is not an exception; nothing stalls silently, it is a worker the run watches');
      assert.strictEqual((await judge(e, R2.id, HOLDS, 'rv2')).state, 'done');
      assert.strictEqual((await viewOf(e, X.id)).review.state, 'holds');
      assert.ok(names(await x.tick()).includes('integrate:done'));
      assert.deepStrictEqual(mergedIds(await snap(e)).sort(), [X.id, F.id].sort());
    } finally { await e.close(); }
  });

  test(`${label}: a second review cancelled stops waiting, and one that refutes is not merged past`, async () => {
    const { e, x, X, R2 } = await setup('sr-x-' + (opts.hand ? 'a' : 'c'), opts);
    try {
      assert.strictEqual((await viewOf(e, X.id)).review.state, 'pending', 'before the cancel the work waits for R2 (the old rule read holds)');
      assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'and the plan does not integrate');
      await e.orch.task.cancel({ task_id: R2.id, reason: 'not wanted' });
      assert.strictEqual((await viewOf(e, X.id)).review.state, 'holds', 'a cancelled review judged nothing');
      assert.ok(names(await x.tick()).includes('integrate:done'));
    } finally { await e.close(); }
    const o = await setup('sr-r-' + (opts.hand ? 'a' : 'c'), opts);
    try {
      assert.strictEqual((await viewOf(o.e, o.X.id)).review.state, 'pending', 'the work waits for R2 after R3 held (the old rule read holds)');
      assert.ok(!names(await o.x.tick()).some((n) => n.startsWith('integrate:')), 'the plan did not integrate past R2 on the way');
      await judge(o.e, o.R2.id, REFUTED, 'rv2');
      assert.strictEqual((await viewOf(o.e, o.X.id)).review.state, 'refuted');
      assert.ok(!names(await o.x.tick()).some((n) => n.startsWith('integrate:')));
      assert.deepStrictEqual(mergedIds(await snap(o.e)), []);
    } finally { await o.e.close(); }
  });
}
