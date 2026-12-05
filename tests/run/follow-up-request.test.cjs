'use strict';
require('../helpers/tmp.cjs');
// follow-up-request.test.cjs — the orchestrator asks for one more follow-up of a review's should-fix findings past max_follow_ups, and the plan makes it.
// Through the real plan executor and real core and git; no process runs. The request is a new version of the review row (core follow-up-request.cjs): it
// writes no task, leaves max_follow_ups alone, and the plan then does what it does for any follow-up (builder in the work's tree, the reviewer that raised the
// findings re-checks, merged head re-checked). A request the tree never allows is named in the done record.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const DRD = require('../../src/run/done-read.cjs');

const test = guarded(nodeTest);
const doneNow = async (e) => doneOf({ runId: M.RUN, tasks: await M.rowsOf(e), integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows });
const stepRows = (e, step) => M.stepsOf(e).filter((s) => s.step === step);

// W merged, its follow-up F1 (the run's one) built and reviewed: the reviewer holds it with a new should-fix finding (review R2). cap 1 is used up.
async function f1Held(e) {
  const s = await F.held(e, { cap: 1 });
  await e.tick(); // W merges
  assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
  const [f1] = await F.followUps(e);
  await F.handIn(e, f1.id, s.wt, 'f1.txt');
  assert.deepStrictEqual(F.names(await e.tick()).filter((x) => x[0] === 'review'), [['review', 'done']]);
  const r2 = await F.reviewOf(e, f1.id), l = M.leaseOf(e, r2.id);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'holds', findings: F.should('f1 misses a case') } });
  await F.evalIn(e, r2.id, e.dir);
  return { ...s, f1, r2 };
}

test('a request past the limit writes no task; the plan then makes it in the work\'s tree, the raiser re-checks it, and the merged head is re-checked', async () => {
  const e = await M.env({ label: 'fur-flow' });
  try {
    const s = await f1Held(e);
    const before = (await M.rowOf(e, s.r2.id)).seq, runBefore = e.raw('SELECT max_follow_ups FROM run')[0].max_follow_ups;
    assert.deepStrictEqual(e.raw('SELECT COUNT(DISTINCT id) AS n FROM task WHERE follows_up IS NOT NULL')[0].n, 1, 'one follow-up before');
    const ask = await e.orch.task.fixFromReview({ review_id: s.r2.id, follow_up: true });
    assert.strictEqual(ask.follow_up_requested.review_id, s.r2.id);
    assert.ok(ask.will.includes('max_follow_ups (1) is unchanged'), ask.will);
    assert.strictEqual(e.raw('SELECT COUNT(DISTINCT id) AS n FROM task WHERE follows_up IS NOT NULL')[0].n, 1, 'a request makes no task');
    assert.strictEqual(e.raw('SELECT max_follow_ups FROM run')[0].max_follow_ups, runBefore, 'the limit is not changed');
    const after = (await M.rowOf(e, s.r2.id)).seq;
    assert.ok(Number(after) > Number(before), 'the review row has a new version, so its claim key moved');
    const again = await e.orch.task.fixFromReview({ review_id: s.r2.id, follow_up: true });
    assert.strictEqual(again.existing, true, 'the same request is granted once');
    assert.strictEqual((await M.rowOf(e, s.r2.id)).seq, after, 'and writes nothing the second time');
    // F1 is not merged: the plan waits for the tree, then merges F1, then makes the request's follow-up
    assert.deepStrictEqual(F.names(await e.tick()), [['integrate', 'done']], JSON.stringify(M.stepsOf(e)));
    assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    const f2 = (await F.followUps(e)).find((t) => t.id !== s.f1.id);
    assert.strictEqual(f2.follows_up.review_id, s.r2.id);
    assert.strictEqual(F.fwd(f2.worktree.path), F.fwd(s.wt), 'in the work\'s tree');
    assert.strictEqual(M.leaseOf(e, f2.id).holder, 'builder-1', 'by the builder that wrote the work');
    assert.strictEqual(String(stepRows(e, 'follow_up').pop().trigger_seq), String(after), 'claimed on the review\'s new version');
    await F.handIn(e, f2.id, s.wt, 'f2.txt');
    await F.review(e, f2.id, 'holds');
    const rv = await M.rowsOf(e).then((r) => r.find((x) => x.acceptance && x.acceptance.verdict === true && (x.depends_on || []).includes(f2.id)));
    assert.strictEqual(M.leaseOf(e, rv.id).holder, 'rv', 'the reviewer that raised the findings re-checks it, not its builder');
    await F.merge(e, f2.id);
    for (let i = 0; i < 2; i++) await e.tick();
    assert.strictEqual((await F.followUps(e)).length, 2, 'the request is used up: no third follow-up');
    const works = (await M.rowsOf(e)).filter((x) => !(x.acceptance && x.acceptance.verdict === true) && !x.repairs);
    assert.strictEqual(works.length, 3, 'the work and its two follow-ups');
    assert.ok(works.every((x) => x.integration && x.integration.state === 'merged' && x.integration.passed === true), 'every merge landed with its head checked: ' + JSON.stringify(works.map((x) => x.integration)));
    const d = await doneNow(e);
    assert.ok(d, 'the run is done');
    assert.strictEqual(d.summary.merged.follow_ups, 2);
    assert.strictEqual(d.summary.follow_up_requests_open, undefined, 'the finding is closed');
  } finally { await e.close(); }
});

test('a fresh executor (a restart) carries the request out: it is a fact on the review row, not a note in a process', async () => {
  const e = await M.env({ label: 'fur-restart' });
  try {
    const s = await f1Held(e);
    await e.orch.task.fixFromReview({ review_id: s.r2.id, follow_up: true });
    await e.tick(); // F1 merges
    const fresh = e.exec();
    assert.deepStrictEqual(F.names(await fresh.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    assert.strictEqual((await F.followUps(e)).length, 2);
  } finally { await e.close(); }
});

test('race: a second pass while the first is between its claim and its write makes nothing; one follow-up exists', async () => {
  const e = await M.env({ label: 'fur-race' });
  try {
    const s = await f1Held(e);
    await e.orch.task.fixFromReview({ review_id: s.r2.id, follow_up: true });
    await e.tick(); // F1 merges
    let hit, open; const reached = new Promise((r) => { hit = r; }), door = new Promise((r) => { open = r; });
    const h = e.h, copy = (o) => { const c = {}; for (const k of Object.keys(o)) c[k] = typeof o[k] === 'function' ? o[k].bind(o) : o[k]; return c; };
    let used = false;
    const stalled = copy(h);
    stalled.policyAs = (seq) => {
      const core = h.policyAs(seq), task = copy(core.task);
      task.fixFromReview = async (a) => { if (!used && a.follow_up) { used = true; hit(); await door; } return core.task.fixFromReview(a); };
      return new Proxy({}, { get: (_, k) => (k === 'task' ? task : core[k]) });
    };
    const a = e.exec({}, stalled), first = a.tick();
    await reached;
    const second = await e.exec().tick(); // another pass reads the same rows while the first holds the claim
    assert.deepStrictEqual(second.steps.filter((x) => x.step === 'follow_up' && x.outcome === 'done'), [], 'the second pass makes nothing');
    open();
    await first;
    assert.strictEqual((await F.followUps(e)).length, 2, 'exactly one follow-up for the request');
  } finally { await e.close(); }
});

test('a request the tree never allows is named in the done record and the closing report, with the task that blocks it', async () => {
  const e = await M.env({ label: 'fur-blocked' });
  try {
    const s = await F.held(e, { cap: 0, label: 'w' });
    const ask = await e.orch.task.fixFromReview({ review_id: s.review.id, follow_up: true });
    assert.strictEqual(ask.follow_up_requested.root, s.t.id);
    assert.deepStrictEqual(F.names(await e.tick()), [['integrate', 'done']]); // the work merges
    const v = await e.orch.task.create({ spec: 'write v.txt', acceptance: M.PASS, tree_of: s.t.id }); // shares the work's branch; no plan, so nothing merges it
    F.write(s.wt, 'v.txt', 'v\n'); F.commit(s.wt, 'v');
    await M.handBack(e, 'builder-1', v, undefined, s.wt);
    for (let i = 0; i < 3; i++) await e.tick();
    assert.strictEqual((await F.followUps(e)).length, 0, `the tree is not clear, so nothing was made: ${JSON.stringify(M.stepsOf(e).map((x) => [x.step, x.outcome, x.error]))}`);
    const d = await doneNow(e);
    assert.ok(d, 'the run still reaches its done wake');
    assert.deepStrictEqual(d.summary.follow_up_requests_open, [{ review: s.review.id, task: s.t.id, root: s.t.id, blocking_task_id: v.id }]);
    assert.ok(d.text.includes(`Follow-up requested 1 (waits on ${v.id})`), d.text);
    const rows = await M.rowsOf(e);
    const report = DRD.derive({ all: rows, integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows }, { run: { id: M.RUN }, workers: [], last_done: {} });
    assert.deepStrictEqual(report.follow_up_requests_open, { count: 1, listed: [{ review: s.review.id, task: s.t.id, blocking_task_id: v.id }] });
  } finally { await e.close(); }
});