'use strict';
require('../helpers/tmp.cjs');
// An older hand fix H of merged work X, in a tree of its own, never reviewed; then a second review refutes X,
// the plan's fix F1 is re-reviewed and held. The retry's unit is the work and F1 only: H, which no review judged, stays off the branch and is listed as not merged.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, makeRepo } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const DS = require('../../src/run/done-summary.cjs');
const { env, workDone, tasksNow, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const RUN = 'test-run';
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);

async function judge(e, review, result, who) {
  const w = await e.worker(who);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}

test('B1: the retry for merged work does not carry an older unreviewed hand fix in a tree of its own', async () => {
  const e = await env('hf-unit');
  try {
    const repo = makeRepo(e.dir); const { work: X } = await workDone(e, PLAN, { repo });
    await e.worker('rv'); await e.worker('rv2');
    const x = e.exec();
    const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
    await judge(e, R1, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv');
    assert.ok(names(await x.tick()).includes('integrate:done'));
    const H = await e.orch.task.create({ spec: 'hand fix: write h.txt', repairs: X.id, acceptance: PASS }); // a tree of its own, no plan, no answer
    const hWt = (await e.op.task.worktreeCreate({ task_id: H.id, repo })).worktree;
    write(hWt.path, 'h.txt', 'h\n'); commit(hWt.path, 'hand fix');
    const hb = await e.worker('builder-h', hWt.path);
    const ha = await e.orch.task.assign({ task_id: H.id, worker_id: 'builder-h' });
    await hb.lease.release({ lease_id: ha.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: H.id, trigger: 'release' })).state, 'done');
    const R2 = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv2' });
    await judge(e, R2.id, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv2');
    await x.tick();
    let s = await snap(e);
    const F1 = s.tasks.find((t) => t.repairs === X.id && t.id !== H.id);
    assert.ok(F1, 'the plan made a fix');
    write(F1.worktree.path, 'fix2.txt', 'f\n'); commit(F1.worktree.path, 'fix');
    await (await e.worker(F1.lease.holder)).lease.release({ lease_id: F1.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F1.id, trigger: 'release' })).state, 'done');
    await x.tick();
    const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F1.id));
    await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
    s = await snap(e);
    // F1's review judged F1's branch, which does not hold H's commits: the work reads pending with H named, and no retry carries H (or anything) until H is reviewed.
    const rv = s.tasks.find((t) => t.id === X.id).review;
    assert.strictEqual(rv.state, 'pending'); assert.strictEqual(rv.unreviewed_fix, H.id);
    assert.strictEqual(due(s).filter((d) => d.step === 'integrate').length, 0, 'no retry is due');
    await x.tick();
    s = await snap(e);
    assert.notStrictEqual(s.tasks.find((t) => t.id === H.id).integration.state, 'merged', 'the unreviewed hand fix is not on the branch');
    const sum = DS.summaryOf({ runId: RUN, all: s.tasks, byId: new Map(s.tasks.map((t) => [t.id, t])), tasks: s.tasks.filter((t) => t.run_id === RUN && t.state !== 'cancelled'), integrates: true });
    assert.ok(sum.not_merged.some((n) => n.id === H.id), 'and the done record lists it');
  } finally { await e.close(); }
});