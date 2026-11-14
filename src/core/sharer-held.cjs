'use strict';
// sharer-held.cjs -- a merge of a branch takes every commit on it, so it takes the work of every task that committed there: the task itself, a
// task made with tree_of, a fix of either, a follow-up worked in the same tree. A task listed in the call, and the work and fixes in its own chain, are the caller's to merge as before.
// Any other done task on the branch must have work that is held, by the same read task.get gives (review-state.cjs, never a second rule):
// every review of any live member of its chain holds. A task with no review is held unless its plan asks for one or would merge it only on a hold. A cancelled task is left to the
// open-sharer rule (a cancelled sharer does not stop a merge). Pure reads: no git, no write.

const { err } = require('./errors.cjs');
const W = require('./methods-worktree.cjs');
const TD = require('./task-derived.cjs');
const PS = require('./policy-stamp.cjs');

const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// The plan a task acts under, read from core's own rows: its own stored plan, else (for a row a policy step made, such as a same-tree follow-up or a fix) that of
// the task it repairs or its one dependency. A reviewed task never reaches this (its review decides), so no other inheritance applies here. null when it has none.
const parse = (v) => { if (v && typeof v === 'object') return v; try { const p = typeof v === 'string' ? JSON.parse(v) : null; return p && typeof p === 'object' ? p : null; } catch { return null; } };
function planOf(E, t, ctx) {
  ctx.byId = ctx.byId || new Map(ctx.all.map((x) => [x.id, x]));
  for (let n = 0; t && n < 100; n++) {
    const p = parse(t.policy);
    if (p) return p;
    if (!PS.byPolicy(E.store, 'task', t.id)) return null;
    t = ctx.byId.get(t.repairs || (Array.isArray(t.depends_on) && t.depends_on.length === 1 ? t.depends_on[0] : null));
  }
  return null;
}

// Why a done sharer's work is not held, or null when it is. With no review made, its plan decides: a plan with a review step asks for one, and a plan that
// integrates on a hold merges only reviewed work (the plan's own single-task rule: nothing merges without a holding review). No plan at all merges by hand, as a single such task does.
function whyNot(E, t, ctx) {
  const rv = TD.of(t, ctx).review;
  if (rv) {
    if (rv.state === 'holds') return null;
    if (rv.state === 'refuted') return `its review ${rv.review_id} refuted it and no fix of it has been reviewed since`;
    if (rv.unreviewed_fix) return `its fix ${rv.unreviewed_fix} has no review (review ${rv.review_id} held before the fix)`;
    return `its review ${rv.review_id} has not answered`;
  }
  const plan = planOf(E, t, ctx);
  if (!plan) return null;
  if (plan.review) return 'its plan asks for a review and none has been made';
  return plan.integrate === 'on_hold' ? 'its plan merges only work whose review holds and none has been made' : null;
}

// Throws E_PRECONDITION for the first task of the call whose branch carries a done, unlisted task that is not held.
function assertHeld(E, tasks) {
  const listed = new Set(tasks.map((t) => t.id));
  let ctx = null;
  for (const t of tasks) {
    for (const s of W.sharing(E, t)) {
      if (listed.has(s.id) || s.state !== 'done' || isReview(s)) continue; // not done: refused earlier; cancelled: the documented way out
      ctx = ctx || TD.context(E);
      const chains = new Set(tasks.map((x) => ctx.reviews.rootOf(x)));
      if (chains.has(ctx.reviews.rootOf(s))) continue; // the listed task's own work and fixes are judged as one chain: the caller's to merge as before
      const why = whyNot(E, s, ctx);
      if (!why) continue;
      throw err('E_PRECONDITION', `task ${t.id}'s branch ${t.worktree.branch} carries the commits of task ${s.id} (${s.state}), whose work is not held: ${why}. A merge takes every commit on the branch. Have it fixed and the fix reviewed (or its review made or answered), or list it in task_ids to merge its work as yours; then integrate task ${t.id} again; sharer ${s.id}`,
        { task_id: t.id, branch: t.worktree.branch, sharer_task_id: s.id, sharer_state: s.state, sharer_not_held: why });
    }
  }
}

module.exports = { assertHeld, whyNot, planOf };
