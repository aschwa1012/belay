'use strict';
// review-made.cjs — which review tasks are "made": a review the orchestrator created with a `review` step of its own (`policy: { review: { worker } | { spawn, share? } }` on
// the review task), which belay hands out once what it covers is done (run/made-review.cjs). A review a plan step made (`policy_made`) or a fix is not one, and neither is a
// review whose plan carries any step but `review` (such a plan on a review is not read). Pure: a row in, a boolean out. The core reads it for the figures task_create answers.

const parse = (v) => { if (v && typeof v === 'object') return v; try { const p = typeof v === 'string' ? JSON.parse(v) : null; return p && typeof p === 'object' ? p : null; } catch { return null; } };
const isReviewRow = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);

const isMade = (t) => {
  const p = isReviewRow(t) && !t.repairs && t.policy_made !== true ? parse(t.policy) : null;
  return !!(p && p.review && Object.keys(p).every((k) => k === 'review' || p[k] == null));
};

// A review task's plan that states a review step with any other step is refused: a review has no build, fix or merge of its own (the works it covers follow their own plans).
// A plan with no review step (only a fix, say) is read as on the line, and so is a null step. `task`: a row, or the new task's acceptance holder.
function refuseOtherSteps(policy, task) {
  if (!isReviewRow(task) || !policy || typeof policy !== 'object' || !policy.review) return;
  const other = Object.keys(policy).filter((k) => k !== 'review' && policy[k] != null);
  if (other.length) throw require('./errors.cjs').err('E_ARGS', `a review task's policy takes a review step alone: ${other.join(', ')} cannot go with it, because a review has no build, fix or merge of its own (the works it covers follow their own plans). Leave ${other.join(', ')} out or set it to null. Nothing was written`, { field: 'policy', reason: 'review_policy_steps', fields: other });
}

// A review task names ONE reviewer: a list of review steps is a work's plan (each entry makes its own review of the work), never a review's. Checked on the plan as stated, before
// a list of one would read as an object.
function refuseList(stated, task) {
  if (!isReviewRow(task) || !stated || typeof stated !== 'object' || !Array.isArray(stated.review)) return;
  throw require('./errors.cjs').err('E_ARGS', 'policy.review must be an object on a review task: { worker: <id> } or { spawn: { agent_type, worker_id? }, share? }. A review has one reviewer; a list of reviewers goes on the plan of the work it judges, where each entry makes its own review', { field: 'policy.review', reason: 'review_policy_list' });
}

// The worker a made review names before belay has handed it out (`worker`, or a spawn's `worker_id`); null for a spawn without one, a label, or a review that is not made.
const intendedWorker = (t) => { if (!isMade(t)) return null; const r = parse(t.policy).review; return r.worker || (r.spawn && r.spawn.worker_id) || null; };

module.exports = { isMade, parse, isReviewRow, refuseOtherSteps, refuseList, intendedWorker };
