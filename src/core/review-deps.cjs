'use strict';
// review-deps.cjs — what a dependency on a review task waits for. A review has no branch and is never merged, so a task that depends on one waits for the review to hold and
// then for the works it judged, as if it depended on them: merged, when their plan merges them. The one reading for the plan's build gate, the tree a dependent is cut from,
// the wakes that ask whether a task is ready, and what task_create says about its start. Pure: `get(id)` -> a task row.

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);

// -> the ids of the works review `t` judged, each by its root (a review of a fix judged the work the fix repairs).
function worksOf(t, get) {
  const rootOf = (id) => { for (let n = 0, u = get(id); u && u.repairs && get(u.repairs) && n < 100; n++) { id = u.repairs; u = get(id); } return id; };
  return [...new Set((Array.isArray(t.depends_on) ? t.depends_on : []).map(rootOf))];
}
// -> `deps` with every review replaced by the works it judged.
const worksBehind = (deps, get) => [...new Set((Array.isArray(deps) ? deps : []).flatMap((d) => (isReview(get(d)) ? worksOf(get(d), get) : [d])))];

// Why a dependency on a review that refuted does not clear, in words, or null for any other review. The fix has a review of its own; the work itself is no substitute, since it is done
// as refuted and a task that depends on it could start on that code. `review.review_id` of a task view names the review that decides now, when the reader has it.
function refusedText(t, get) {
  if (!isReview(t) || require('./review-state.cjs').verdictOf(t) !== 'refuted') return null;
  const map = require('./review-verdicts.cjs').mapOf(t) || {}; // a review of several tasks says it per task: the ones it held are not named
  const deps = Array.isArray(t.depends_on) ? t.depends_on : [], holds = (d) => !!map[d] && map[d].verdict === 'holds';
  const bad = worksOf({ depends_on: deps.filter((d) => !holds(d)) }, get), held = worksOf({ depends_on: deps.filter(holds) }, get);
  const now = [...new Set(bad.map((w) => (get(w) || {}).review).filter((r) => r && r.review_id && r.review_id !== t.id && r.state !== 'refuted').map((r) => r.review_id))];
  const go = now.length === bad.length ? `cancel this task and create it again with depends_on ${[...now, ...held].join(', ')}` : `once the fix has that review, cancel this task and create it again with depends_on the new review${held.length ? ` and ${held.join(', ')}` : ''}`;
  return { works: bad, text: `it refuted ${bad.join(', ')} and stays refuted unless it is judged again. The fix is judged by a review of its own: ${go}` };
}

module.exports = { isReview, worksOf, worksBehind, refusedText };
