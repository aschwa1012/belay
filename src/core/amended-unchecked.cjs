'use strict';
// amended-unchecked.cjs — handed-back work whose acceptance was amended after its checks ran. Its results judge an acceptance that is gone, and nothing judges
// it by itself: the evaluation of that hand-back is over, and the plan takes no step on it (policy-rounds.cjs action). belay does not start one, since it would
// race with the orchestrator's own next call; it says so in the amend's answer (methods-task-amend.cjs) and in `blocked_by` (gate-facts.cjs). Pure.

const is = (t) => !!(t && t.state === 'released' && t.handoff && t.results && t.results.stale && Number(t.results.evaluated_at) >= Number(t.handoff.at));

const TEXT = 'not checked against the new acceptance: call task_evaluate'; // under 80 characters: a listing cuts there (views-settled.cjs)
// A check called by hand that fails starts no fix round (policy-rounds.cjs reads belay's own evaluations only); a review's verdict is judged from the hand-back, so nothing is said for one.
const answer = (t) => `the work handed back for ${t.id} is ${TEXT}${t.acceptance && t.acceptance.verdict === true ? '' : '. If that check fails, belay starts no fix round for it: give the task to a worker again with task_assign'}`;

module.exports = { is, TEXT, answer };
