'use strict';
// policy-follow-up.cjs — when the follow_up step is due and who works what it makes (ADR 0064). A held review's should-fix findings are
// worked, by default, by the builder that wrote the work, in the work's own tree, and re-checked by the reviewer that raised them. The follow-up is
// due once the work has merged (with its merged head re-checked and no failed check), so no commit of it can ride a merge of the work or of a fix of the
// work, and nothing unreviewed reaches the integration branch; it merges as a second, small merge. The work's own merge is never delayed. A plan that
// merges nothing owes the follow-up as soon as the review holds, in a tree of its own with no builder named (belay does not merge the work first there, so the work's branch must not carry it). Pure functions on task rows.

const BG = require('./build-gate.cjs');
const PW = require('./policy-wakes.cjs');
const RT = require('./review-trigger.cjs');
const RQ = require('../core/follow-up-request.cjs'); // the orchestrator's request for one more, on the review row

const handBy = (t) => (t && t.handoff && typeof t.handoff.by === 'string' ? t.handoff.by : null);
// A follow-up worked in its work's own tree (the plan's default): it shares the work's tree and branch, as a fix does.
const sameTree = (t) => !!(t && t.follows_up && t.worktree && t.worktree.inherited_from != null);

// The held review whose should-fix findings work `x` is owed a follow-up for, or null: the plan asks for follow-ups, the review holds with
// should-fix findings no follow-up answers yet, the run's max_follow_ups leaves one, and (for a plan that merges) the work has landed: merged, with no failed
// check. While the work's merge is pending (a conflict round, a failed merge check) nothing is owed, so the builder is never in the tree on top of work that can
// still merge; if the work never merges no follow-up is made, and the findings stay in the review and in the done summary's should-fix count. Past the cap nothing is owed.
function owed(x, plan, runId, byId, all) {
  if (x.repairs || !plan || plan.follow_up !== 'plan' || !x.review || x.review.state !== 'holds') return null;
  // Past the limit (or on a follow-up's own review, which the plan never follows up by itself) a review is owed only on the orchestrator's request, recorded on the review row (core follow-up-request.cjs).
  const own = !x.follows_up && x.review.follow_ups_left !== 0;
  const root = x.follows_up ? x.follows_up.root : x.id; // a follow-up's own review is followed up in the root work's tree
  const asked = (R) => { const q = RQ.of(R, root); return !!q && q.run_id === runId; };
  if (plan.integrate && !PW.mergedOk(x)) return null;
  // A second follow-up in the work's tree waits for the first one's merge: both are on one branch, so the second's reviewer would otherwise read the first's unreviewed commits, and nothing may merge on them.
  if (plan.integrate && all.some((t) => sameTree(t) && t.run_id === runId && t.state !== 'cancelled' && (t.follows_up.task_id === x.id || t.follows_up.root === root) && !PW.mergedOk(t))) return null;
  // Nothing else that works on the work's branch (a tree_of sharer, a fix, an earlier follow-up and its fixes) may still be able to merge: core refuses the follow-up then (follow-up-tree.cjs, the rule in force
  // under any interleaving); this read only spares a claim that would be refused every tick.
  const br = x.worktree && x.worktree.branch;
  if (plan.integrate && br && all.some((t) => t.id !== x.id && t.state !== 'cancelled' && t.worktree && t.worktree.branch === br && !(t.acceptance && t.acceptance.verdict === true) && !PW.mergedOk(t))) return null;
  // The deciding review first, then any other review of the work that holds (a panel): the should-fix findings of every one of them are owed, in one follow-up (the core quotes them all).
  for (const R of [byId.get(x.review.review_id), ...require('./review-panel.cjs').otherHolders(x, byId, all, runId, PW)]) if (R && (own || asked(R)) && stands(R, x, runId, byId, all)) return R;
  return null;
}

// Whether the holding review `R` has should-fix findings of this work that no follow-up answers yet.
function stands(R, x, runId, byId, all) {
  const facts = R.run_id === runId && BG.isRelease(R) ? require('./review-wake.cjs').reviewOf(RT.viewOf(R, x, byId, PW.rootOf)) : null; // a review over several tasks: this work's own verdict and findings
  if (!facts || facts.should_fix.n <= 0) return false;
  const ids = (t) => (Array.isArray(t.follows_up.review_ids) ? t.follows_up.review_ids : []);
  const answered = all.some((t) => t.follows_up && (t.follows_up.review_id === R.id || ids(t).includes(R.id)) && (!RT.many(R) || t.follows_up.root === x.id)); // a review over several tasks is answered per work
  return !(answered || (RT.many(R) && !RT.shouldFixFor(R, x, byId, PW.rootOf)));
}

// The step due on work `x`, or null. `worker`: the builder that wrote the judged work, who takes the follow-up in the work's tree; `raised`: the reviewer that
// raised the findings, who stays where it is while a dead builder is brought back (it re-checks the follow-up).
function due(x, plan, rev, { runId, byId, all }) {
  const R = owed(x, plan, runId, byId, all);
  if (!R) return null;
  const judgedId = RT.many(R) ? RT.judgedOf(R, x, byId, PW.rootOf) : null;
  return { step: 'follow_up', task_id: x.id, trigger: RT.trigger(R, x), policy_rev: rev, review_id: R.id, worker: plan.integrate ? (handBy(judgedId ? byId.get(judgedId) : x) || handBy(x)) : null, raised: handBy(R), ...(judgedId ? { judged: judgedId } : {}), ...(R.id !== x.review.review_id ? { other: true } : {}) }; // other: a holding review of a panel that is not the deciding one
}

// The reviewer that raised the findings a same-tree follow-up answers, who re-checks it; never the builder of the follow-up (no self-review).
function raiser(x, byId) {
  if (!sameTree(x)) return null;
  const w = handBy(byId.get(x.follows_up.review_id));
  return w && w !== handBy(x) ? w : null;
}

// Every reviewer whose findings a same-tree follow-up carries (the deciding review's first), each of whom re-checks it; never the builder of the follow-up.
function raisers(x, byId) {
  if (!sameTree(x)) return [];
  const ids = [x.follows_up.review_id, ...(Array.isArray(x.follows_up.review_ids) ? x.follows_up.review_ids : [])];
  return [...new Set(ids.map((id) => handBy(byId.get(id))).filter((w) => w && w !== handBy(x)))];
}

// Whether work `w` still has follow-up work in hand: one owed, or one made and not yet finished (`finished(t)`: merged, or cancelled). The workers a step
// spawned for `w` are kept until then, since the builder takes the follow-up and the reviewer re-checks it. Nothing is in hand once it can no longer
// go on without the orchestrator: `halted` (the ids a task takes no step on) holds the work, or the follow-up; or the follow-up stands refuted at its fix cap.
// Those workers are then released like any worker of finished work, and the orchestrator, woken for the halt, decides.
function pending(w, plan, rows, runId, finished, halted = new Set()) {
  if (halted.has(w.id)) return false;
  const byId = new Map(rows.map((t) => [t.id, t]));
  if (owed(w, plan, runId, byId, rows)) return true;
  const stuck = (t) => halted.has(t.id) || !!(t.review && t.review.state === 'refuted' && t.review.rounds_left === 0);
  return rows.some((t) => t.follows_up && t.run_id === runId && t.state !== 'cancelled' && (t.follows_up.task_id === w.id || t.follows_up.root === w.id) && !finished(t, byId) && !stuck(t));
}

module.exports = { owed, due, raiser, raisers, pending, sameTree, handBy };
