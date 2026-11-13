'use strict';
require('../helpers/tmp.cjs');
// follow-up-tree-cases.test.cjs -- the case table of the one-follow-up-per-tree rule: a same-tree follow-up of a work is refused while anything on that tree's branch can still merge,
// or while the work's review does not hold, and written once the tree is clear. The follow_up step's own call is made directly under a claim, so the core's guard (follow-up-tree.cjs,
// called by task.create in the turn that writes the row) is what answers, not the plan's read. The REAL core and git; no process runs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const FT = require('../../src/core/follow-up-tree.cjs');

const test = guarded(nodeTest);

// A work held and merged, its first follow-up made by the plan (building, in the work's tree), and a second holding review of the work with its own should-fix finding:
// what the follow-up step would write a second follow-up for.
// late: the second review is made by the case, after its own steps.
async function withFirst(e, label, late = false) {
  const h = await F.held(e, { label });
  await e.tick(); // the work merges
  await e.tick(); // its follow-up
  const [f1] = await F.followUps(e);
  assert.ok(f1 && f1.worktree.inherited_from, 'the first follow-up is in the work\'s tree');
  return { ...h, f1, label, ...(late ? {} : await second(e, h.t, label)) };
}
async function second(e, t, label) { return { r2: (await M.reviewed(e, t, `r2-${label}`, 'holds', { findings: F.should(`second finding of ${label}`), judge: 'rv3' })).review }; }
const toBuilt = (e, s) => F.handIn(e, s.f1.id, s.wt, 'f1.txt');
const toReview = async (e, s) => { await toBuilt(e, s); await e.tick(); }; // the plan sends it to its reviewer
async function toHeld(e, s) { await toBuilt(e, s); await F.review(e, s.f1.id, 'holds'); }
async function toMerged(e, s) { await toHeld(e, s); await F.merge(e, s.f1.id); }
// F1 merged, then refuted by a review made after the merge: the plan makes its fix, which is building in the work's tree.
async function toFixBuilding(e, s) { await toMerged(e, s); await M.reviewed(e, await M.rowOf(e, s.f1.id), 'late', 'refuted', { judge: 'rv5' }); await e.tick(); }

// [name, build the state -> { taskId, reviewId } of the follow-up attempted, expected: the id the refusal names (a function of the state) or null when it is written]
const CASES = [
  ['work unmerged', async (e) => { const h = await F.held(e); return { ...h, taskId: h.t.id, reviewId: h.review.id }; }, (s) => s.t.id],
  ['work merged, no earlier follow-up (the first follow-up)', async (e) => { const h = await F.held(e); await e.tick(); return { ...h, taskId: h.t.id, reviewId: h.review.id }; }, () => null],
  ['work merged and then refuted by a later review', async (e) => { const h = await F.held(e); await e.tick(); await M.reviewed(e, h.t, 'late', 'refuted', { judge: 'rv5' }); return { ...h, taskId: h.t.id, reviewId: h.review.id }; }, 'review refuted'],
  ['earlier follow-up building', async (e) => { const s = await withFirst(e, 'b'); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, (s) => s.f1.id],
  ['earlier follow-up built, not reviewed', async (e) => { const s = await withFirst(e, 'c'); await toBuilt(e, s); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, (s) => s.f1.id],
  ['earlier follow-up in review', async (e) => { const s = await withFirst(e, 'd'); await toReview(e, s); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, (s) => s.f1.id],
  ['earlier follow-up held, not merged', async (e) => { const s = await withFirst(e, 'e'); await toHeld(e, s); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, (s) => s.f1.id],
  ['earlier follow-up merged', async (e) => { const s = await withFirst(e, 'f'); await toMerged(e, s); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, () => null],
  ['earlier follow-up cancelled', async (e) => { const s = await withFirst(e, 'g'); await e.orch.task.cancel({ task_id: s.f1.id }); return { ...s, taskId: s.t.id, reviewId: s.r2.id }; }, () => null],
  ['earlier follow-up refuted after its merge, its fix building', async (e) => { const s = await withFirst(e, 'h', true); await toFixBuilding(e, s); const n = await second(e, s.t, 'h'); return { ...s, ...n, taskId: s.t.id, reviewId: n.r2.id }; }, (s) => `${s.f1.id}-fix-1`],
  ['a tree_of sharer open', async (e) => { const h = await F.held(e, { label: 'i' }); await e.tick(); const v = await e.orch.task.create({ spec: 'v', acceptance: M.PASS, policy: F.PLAN, tree_of: h.t.id }); return { ...h, taskId: h.t.id, reviewId: h.review.id, v }; }, (s) => s.v.id],
  ['a tree_of sharer done, not reviewed', async (e) => { const h = await F.held(e, { label: 'j' }); await e.tick(); const v = await e.orch.task.create({ spec: 'v', acceptance: M.PASS, policy: F.PLAN, tree_of: h.t.id }); F.write(h.wt, 'v.txt', 'v\n'); F.commit(h.wt, 'v'); await M.handBack(e, 'builder-1', v, undefined, h.wt); return { ...h, taskId: h.t.id, reviewId: h.review.id, v }; }, (s) => s.v.id],
  ['a tree_of sharer merged', async (e) => { const h = await F.held(e, { label: 'k' }); await e.tick(); const v = await e.orch.task.create({ spec: 'v', acceptance: M.PASS, policy: F.PLAN, tree_of: h.t.id }); F.write(h.wt, 'v.txt', 'v\n'); F.commit(h.wt, 'v'); await M.handBack(e, 'builder-1', v, undefined, h.wt); await M.reviewed(e, v, 'rvv', 'holds', { judge: 'rv' }); await F.merge(e, v.id); return { ...h, taskId: h.t.id, reviewId: h.review.id, v }; }, () => null],
  ['a review task given the work\'s tree, open (it commits nothing)', async (e) => { const h = await F.held(e, { label: 'n' }); await e.tick(); await e.orch.task.create({ spec: 'look', acceptance: { verdict: true }, tree_of: h.t.id }); return { ...h, taskId: h.t.id, reviewId: h.review.id }; }, () => null],
];

for (const [name, build, expected] of CASES) {
  test(`one follow-up per tree: ${name}`, async () => {
    const e = await M.env({ label: `fu-tree-${name.replace(/\W+/g, '-').slice(0, 30)}` });
    try {
      const s = await build(e);
      const before = (await F.followUps(e)).map((t) => t.id);
      const { made, err } = await F.direct(e, s.taskId, s.reviewId);
      const after = (await F.followUps(e)).map((t) => t.id);
      if (typeof expected === 'function' && expected(s) === null) {
        assert.ok(made && !err, `written: ${err && err.message}`);
        assert.strictEqual(after.length, before.length + 1, 'exactly one row was written');
        assert.ok(made.worktree.inherited_from != null, 'in the work\'s own tree');
        return;
      }
      assert.ok(err, 'refused');
      assert.deepStrictEqual(after, before, 'nothing was written');
      assert.strictEqual(err.code, 'E_PRECONDITION', `${err.code}: ${err.message}`);
      if (typeof expected === 'string') { assert.match(err.message, /refuted/, err.message); return; }
      const id = expected(s);
      assert.strictEqual(err.detail.tree_not_clear, true, 'marked for the plan: not now');
      assert.strictEqual(err.detail.blocking_task_id, id, `names the task that is not merged: ${err.message}`);
      assert.ok(err.message.includes(id), err.message);
      assert.match(err.message, /Nothing was written\. Wait for \S+ to merge/, 'the remedy');
    } finally { await e.close(); }
  });
}

test('the guard itself refuses when the work\'s review stops holding between the step\'s read and its write', async () => {
  const e = await M.env({ label: 'fu-tree-review-moved' });
  try {
    const h = await F.held(e, { label: 'm' });
    await e.tick(); // the work merges: the tree is clear
    await M.reviewed(e, h.t, 'late', 'refuted', { judge: 'rv5' });
    const tree = (await M.rowOf(e, h.t.id)).worktree;
    const E = e.orch.owner.engine;
    assert.throws(() => FT.assertClear(E, 'new-id', { task_id: h.t.id, root: h.t.id, review_id: h.review.id }, tree), (err) => err.code === 'E_PRECONDITION' && err.detail.state === 'refuted' && err.detail.tree_not_clear === true && /Fix or re-judge first/.test(err.message), 'refused');
  } finally { await e.close(); }
});

test('a merge that passed its checks is landed; a failed check, a conflict, a failure and no merge at all are not', () => {
  assert.strictEqual(FT.landed({ state: 'merged', passed: true }), true);
  assert.strictEqual(FT.landed({ state: 'merged' }), true, 'no check ran on it');
  assert.strictEqual(FT.landed({ state: 'merged', passed: false }), false, 'its own check failed');
  assert.strictEqual(FT.landed({ state: 'merged', passed: true, checks_passed: false }), false, 'the merge-level checks failed');
  for (const state of ['conflict', 'failed', 'merging', 'abandoned', 'not_merged']) assert.strictEqual(FT.landed({ state }), false, state);
  assert.strictEqual(FT.landed(null), false);
});
