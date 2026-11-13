'use strict';
require('../helpers/tmp.cjs');
// follow-up-tree-mirror.test.cjs -- through the real plan executor: what must NOT hold a follow-up back. The plan's own read (policy-follow-up.cjs owed) mirrors core's tree rule, so
// it must not count a cancelled task or a review task as unmerged work on the branch; and the follow_up step maps only the tree refusal to "not now": any other refusal ends as it
// does on the line, in an exception. Last: a no-plan sharer that is never merged holds follow-ups back, and the run still ends and names the finding open. The REAL core and git.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');

const test = guarded(nodeTest);
const LOOK = { verdict: 'holds', summary: 'looked', findings: [] };
// A review task in the work's tree, handed back done by a worker that sits in that tree.
async function look(e, task, id, wt) {
  const w = await e.worker(id, wt);
  const a = await e.orch.task.assign({ task_id: task.id, worker_id: id });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: LOOK });
  await F.evalIn(e, task.id, wt);
}
const stepsOf = (e, step) => M.stepsOf(e).filter((s) => s.step === step);
const doneNow = async (e) => doneOf({ runId: M.RUN, tasks: await M.rowsOf(e), integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows });
const bad = (e) => stepsOf(e, 'follow_up').filter((x) => x.outcome === 'exception' || x.outcome === 'skipped').map((x) => `${x.outcome}: ${x.error}`);
// The work, held with a should-fix finding and merged by the plan.
async function merged(e, label, cap = 3) {
  const h = await F.held(e, { cap, label });
  await e.tick(); // the work merges
  return h;
}
const second = async (e, t, label) => (await M.reviewed(e, t, `r2-${label}`, 'holds', { findings: F.should(`second finding of ${label}`), judge: 'rv3' })).review;
// A follow-up in the tree is taken through its whole life by the plan.
async function finish(e, wt, f) {
  await F.handIn(e, f.id, wt, `${String(f.id).slice(-6)}.txt`); await F.review(e, f.id, 'holds'); await F.merge(e, f.id);
  for (let i = 0; i < 2; i++) await e.tick();
}

test('an earlier follow-up in the tree was cancelled: the next follow-up IS made, merges, and the run is done', async () => {
  const e = await M.env({ label: 'mirror-cancelled' });
  try {
    const h = await merged(e, 'c');
    await e.tick(); // the first follow-up
    const [f1] = await F.followUps(e);
    assert.ok(f1 && f1.worktree.inherited_from, 'the first follow-up is in the work\'s tree');
    await e.orch.task.cancel({ task_id: f1.id });
    await second(e, h.t, 'c'); // the work now owes a second follow-up
    for (let i = 0; i < 3; i++) await e.tick();
    const live = (await F.followUps(e)).filter((t) => t.id !== f1.id);
    assert.strictEqual(live.length, 1, `the second follow-up is made though a cancelled one is on the branch: ${JSON.stringify(bad(e))}`);
    await finish(e, h.wt, live[0]);
    assert.ok(await doneNow(e), 'the run reaches its done wake');
  } finally { await e.close(); }
});

test('a review task holds the work\'s tree, open: it commits nothing, so the follow-up IS made and merges', async () => {
  const e = await M.env({ label: 'mirror-review-open' });
  try {
    const h = await merged(e, 'r');
    const open = await e.orch.task.create({ spec: 'look at the work', acceptance: { verdict: true }, tree_of: h.t.id });
    assert.strictEqual(F.fwd((await M.rowOf(e, open.id)).worktree.path), F.fwd(h.wt), 'the review task is in the work\'s tree');
    for (let i = 0; i < 2; i++) await e.tick();
    const [f1] = await F.followUps(e);
    assert.ok(f1, `the follow-up is made with an open review task on the branch: ${JSON.stringify(bad(e))}`);
    await e.orch.task.cancel({ task_id: open.id }); // an open task sharing the branch would refuse the merge itself
    await finish(e, h.wt, f1);
    assert.ok(await doneNow(e), 'the run reaches its done wake');
  } finally { await e.close(); }
});

test('a review task holds the work\'s tree, done and never merged: the follow-up IS made and merges', async () => {
  const e = await M.env({ label: 'mirror-review-done' });
  try {
    const h = await merged(e, 'd');
    const rt = await e.orch.task.create({ spec: 'look at the work', acceptance: { verdict: true }, depends_on: [h.t.id], tree_of: h.t.id });
    await look(e, rt, 'look-1', h.wt);
    assert.strictEqual((await M.rowOf(e, rt.id)).state, 'done', 'a review task in the work\'s tree, done');
    for (let i = 0; i < 2; i++) await e.tick();
    const [f1] = await F.followUps(e);
    assert.ok(f1, `the follow-up is made with a done review task on the branch: ${JSON.stringify(bad(e))}`);
    await finish(e, h.wt, f1);
    assert.ok(await doneNow(e), 'the run reaches its done wake');
  } finally { await e.close(); }
});

test('a follow-up step refused for a reason other than the tree ends as it does on the line: an exception, not a silent retake', async () => {
  const e = await M.env({ label: 'mirror-other-precondition' });
  try {
    const h = await merged(e, 'o');
    // After its merge the work's branch is moved back one commit, so no commit on it is what the work was judged on: core refuses the follow-up E_PRECONDITION, but not for the tree.
    execFileSync('git', ['-C', h.wt, 'reset', '--hard', 'HEAD~1'], { stdio: 'pipe' });
    for (let i = 0; i < 3; i++) await e.tick();
    const steps = stepsOf(e, 'follow_up');
    assert.deepStrictEqual(steps.map((s) => s.outcome), ['exception'], JSON.stringify(steps));
    assert.match(steps[0].error, /E_PRECONDITION.*was judged on/, steps[0].error);
    assert.strictEqual((await F.followUps(e)).length, 0, 'nothing was written');
  } finally { await e.close(); }
});

test('a sharer under no plan that is never merged holds follow-ups back in its tree; the run still ends and the done record names the finding open', async () => {
  const e = await M.env({ label: 'mirror-no-plan-sharer' });
  try {
    const h = await merged(e, 'n');
    const v = await e.orch.task.create({ spec: 'write v.txt', acceptance: M.PASS, tree_of: h.t.id }); // no plan: nothing will merge it
    F.write(h.wt, 'v.txt', 'v\n'); F.commit(h.wt, 'v');
    await M.handBack(e, 'builder-1', v, undefined, h.wt);
    for (let i = 0; i < 4; i++) await e.tick();
    assert.strictEqual((await F.followUps(e)).length, 0, 'no follow-up while the sharer is unmerged');
    assert.deepStrictEqual(bad(e), [], 'no step ended in an exception or a skip');
    const d = await doneNow(e);
    assert.ok(d, 'the run reaches its done wake');
    assert.ok(JSON.stringify(d).includes(h.t.id), `the finding of the work is named open: ${JSON.stringify(d).slice(0, 400)}`);
  } finally { await e.close(); }
});
