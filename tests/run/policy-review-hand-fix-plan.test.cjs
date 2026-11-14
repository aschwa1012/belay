'use strict';
require('../helpers/tmp.cjs');
// The edges of "a fix made by hand with no review is not held" (policy-review-hand-fix.test.cjs has the base cases). REAL core, REAL plan executor.
//  - a hand fix that carries its own plan naming re_review is re-reviewed by the plan, not halted by an exception;
//  - a hand fix with depends_on the work, made after an earlier refutation was answered, is still unreviewed (only a recorded `answers` counts);
//  - the work refuted (or a review out) is not also called unreviewed: the plan's fix step is not halted by it;
//  - the refusal texts of a sharer and a follow-up name the fix, not a review that did answer.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, makeRepo } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const RUN = 'test-run';
const HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);
const view = async (e, id) => (await snap(e)).tasks.find((t) => t.id === id);
const re1 = (s) => PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 're_review');

async function judge(e, review, result = HOLDS, who = 'rv') {
  const w = await e.worker(who);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}
// A fix the orchestrator makes by hand (task_create with repairs), worked by builder-1 and done on the release evaluation.
async function handFix(e, work, extra = {}) {
  const F = await e.orch.task.create({ spec: 'hand fix: add f.txt', repairs: work.id, tree_of: work.id, acceptance: PASS, ...extra });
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

test('B1: a hand fix with its own plan naming re_review is re-reviewed by the plan, with no exception halting it; without re_review the orchestrator is told', async () => {
  const { e, x, X, R1 } = await start('hfp-b1');
  try {
    await judge(e, R1);
    const F = await handFix(e, X, { policy: { re_review: 'refuter', integrate: 'on_hold' } });
    const rv = (await view(e, X.id)).review;
    assert.strictEqual(rv.state, 'pending', 'the earlier hold does not cover the fix');
    assert.strictEqual(rv.unreviewed_fix, F.id);
    assert.deepStrictEqual(re1(await snap(e)), [], 'the fix\'s own plan reviews it: nothing to tell');
    const out = names(await x.tick());
    assert.ok(out.some((n) => n.startsWith('re_review:')), `the plan takes its own re_review step: ${JSON.stringify(out)}`);
    assert.ok(!out.some((n) => n.startsWith('integrate:')), 'and merges nothing before the fix is reviewed');
  } finally { await e.close(); }
  const o = await start('hfp-b1-none');
  try {
    await judge(o.e, o.R1);
    const F = await handFix(o.e, o.X, { policy: { integrate: 'on_hold' } }); // a plan with no re_review step: nothing will review it
    const ex = re1(await snap(o.e));
    assert.strictEqual(ex.length, 1, 'one E1, whichever rule raises it');
    assert.strictEqual(ex[0].trigger.id, F.id);
    assert.ok(!names(await o.x.tick()).some((n) => n.startsWith('re_review:')));
  } finally { await o.e.close(); }
});

test('B2: a hand fix that depends_on the work, made after an answered refutation, is unreviewed too: the plan merges nothing', async () => {
  const { e, x, X, R1 } = await start('hfp-b2');
  try {
    await judge(e, R1, REFUTED);
    await x.tick(); // the plan's fix F1
    const F1 = (await snap(e)).tasks.find((t) => t.repairs === X.id);
    assert.ok(F1 && F1.lease, 'the fix is leased to a builder');
    write(F1.worktree.path, 'f1.txt', 'f\n'); commit(F1.worktree.path, 'fix');
    await (await e.worker(F1.lease.holder)).lease.release({ lease_id: F1.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F1.id, trigger: 'release' })).state, 'done');
    await x.tick();
    const R2 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F1.id));
    assert.ok(R2 && R2.lease, 'the fix is re-reviewed');
    await judge(e, R2.id, HOLDS, R2.lease.holder);
    assert.strictEqual((await view(e, X.id)).review.state, 'holds', 'the chain holds with the plan\'s fix reviewed');
    const F2 = await handFix(e, X, { depends_on: [X.id] });
    const rv = (await view(e, X.id)).review;
    assert.strictEqual(rv.state, 'pending', 'the review of F1 does not cover F2, though F2 depends_on the work an answered refutation judged');
    assert.strictEqual(rv.unreviewed_fix, F2.id);
    assert.ok(!names(await x.tick()).some((n) => n.startsWith('integrate:')), 'the plan does not merge an unreviewed fix');
    assert.strictEqual(re1(await snap(e)).length, 1);
  } finally { await e.close(); }
});

test('S3: when the work is refuted, an unreviewed hand fix adds no second reason: no unreviewed_fix, no E1, and the plan\'s fix step is not halted', async () => {
  const { e, x, X, R1 } = await start('hfp-s3');
  try {
    const F = await handFix(e, X); // done while R1 has not answered
    assert.strictEqual((await view(e, X.id)).review.state, 'pending');
    await judge(e, R1, REFUTED);
    const rv = (await view(e, X.id)).review;
    assert.strictEqual(rv.state, 'refuted');
    assert.strictEqual(rv.unreviewed_fix, undefined, `refuted already stops the work; the fix ${F.id} is not named`);
    assert.deepStrictEqual(re1(await snap(e)), []);
    assert.ok(names(await x.tick()).some((n) => n.startsWith('fix:')), 'the plan sends the work back for a fix');
  } finally { await e.close(); }
});

test('S4: a sharer and a follow-up refused because of a hand fix name the fix, not a review that did answer', async () => {
  const { e, X, R1 } = await start('hfp-s4');
  try {
    await judge(e, R1);
    const F = await handFix(e, X);
    const SH = require('../../src/core/sharer-held.cjs');
    const TD = require('../../src/core/task-derived.cjs');
    const real = TD.of;
    TD.of = () => ({ review: { state: 'pending', review_id: R1, unreviewed_fix: F.id } });
    try {
      const why = SH.whyNot({}, { id: X.id }, {});
      assert.ok(why.includes(F.id) && /has no review/.test(why) && !/has not answered/.test(why), why);
    } finally { TD.of = real; }
    const FT = require('../../src/core/follow-up-tree.cjs');
    const RS = require('../../src/core/review-state.cjs');
    const realOf = RS.ofTask;
    RS.ofTask = () => ({ state: 'pending', review_id: R1, unreviewed_fix: F.id });
    try {
      await assert.rejects(async () => FT.assertClear({ store: e.orch.owner.engine.store }, 'fu', { task_id: X.id, root: X.id }, 'tree'), (err) => err.code === 'E_PRECONDITION' && err.message.includes(F.id) && /has no review/.test(err.message) && !/is pending, decided/.test(err.message), 'the follow-up refusal names the fix');
    } finally { RS.ofTask = realOf; }
  } finally { await e.close(); }
});
