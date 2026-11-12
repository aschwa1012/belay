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

module.exports = { isMade, parse, isReviewRow, refuseOtherSteps };
