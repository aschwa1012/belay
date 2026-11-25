'use strict';
// follow-up-tree.cjs -- ADR 0064 amendment (proposed): at most one unmerged follow-up in a work's tree. A same-tree follow-up is built on the branch of the work it follows, so a
// second piece of work let in while anything on that branch can still merge puts unreviewed commits on one branch, and whichever merges first carries the other's.
// The rule is checked here, in the turn that writes the follow-up's row (checkCap, called by task.create), so no interleaving of two passes can break it.
// A same-tree follow-up of work W is refused while (1) any task that works on that branch (W, a tree_of sharer, a fix of any of them, an earlier follow-up and its fixes)
// is not merged with its checks passed, or (2) W's review does not hold (review-state.cjs, never a second rule). A cancelled task and a review task add no commits.
// Pure reads of the rows; nothing is written. An own-tree follow-up is not touched.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');

// Merged, and its checks did not fail: the per-task fact task.get gives (integration-state.cjs), the same test the plan's `mergedOk` makes.
const landed = (i) => !!i && i.state === 'merged' && i.passed !== false && i.checks_passed !== false && !(i.checks_unfinished && i.checks_unfinished.length);
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);

function assertClear(E, id, fu, tree) {
  const W = require('./methods-worktree.cjs'), TD = require('./task-derived.cjs'), RS = require('./review-state.cjs');
  const judged = rows.current(E.store, 'task', fu.task_id);
  if (!judged) return;
  const ctx = TD.context(E);
  const stands = RS.ofTask(judged, ctx.reviews);
  if (stands && stands.state !== 'holds') {
    throw err('E_PRECONDITION', `${stands.unreviewed_fix ? `the work's fix ${stands.unreviewed_fix} has no review (review ${stands.review_id} held before it)` : `the work's review is ${stands.state}, decided by review ${stands.review_id}`}; a follow-up is written only while the work's review holds. Nothing was written. Fix or re-judge first`, { task_id: id, root: fu.root, judged: judged.id, deciding_review: stands.review_id, state: stands.state, tree_not_clear: true });
  }
  const onBranch = new Map([[judged.id, judged]]);
  for (const s of W.sharing(E, { id, worktree: tree })) onBranch.set(s.id, s);
  const open = [...onBranch.values()].filter((t) => t.state !== 'cancelled' && !isReview(t) && !landed(TD.of(t, ctx).integration)).sort((a, b) => Number(a.seq) - Number(b.seq));
  if (!open.length) return;
  const b = open[0], branch = (b.worktree && b.worktree.branch) || tree.branch;
  throw err('E_PRECONDITION', `task ${b.id} (${b.state}${b.follows_up ? ', a follow-up' : b.repairs ? ', a fix' : ''}) works on branch ${branch} and has not merged with its checks passed; a follow-up made in this tree now would ride its merge unreviewed. Nothing was written. Wait for ${b.id} to merge (the plan retakes the step then), or cancel it`, { task_id: id, root: fu.root, blocking_task_id: b.id, blocking_state: b.state, branch, tree_not_clear: true });
}

module.exports = { assertClear, landed };
