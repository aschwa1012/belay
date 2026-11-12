'use strict';
// review-panel.cjs — a work that several reviewers judge at once (a panel): the facts the plan's steps need about the others. The derived state
// (core/review-state.cjs) already holds the rule: the work holds only when every review of its current head holds, one unanswered refutation
// refutes it, and a refutation is answered once per decided review of its fix. These functions let the steps act on that rule; they decide nothing
// the state does not. Pure functions on task rows.

const RS = require('../core/review-state.cjs');

const arr = (v) => (Array.isArray(v) ? v : []);
const handBy = (t) => (t && t.handoff && typeof t.handoff.by === 'string' ? t.handoff.by : null);

// The reviews a fix for the refutation `review` waits for: the other reviews of the task `judged` that have not answered (`reviewsOf`: task id -> its reviews that
// are not cancelled), and the reviews of a fix that already answers it that have not (a second fix would rewrite what they judge). It carries the findings of every
// reviewer who refuted, and is made once. -> [{ id, holder }]; `fixes`: the fix tasks of the work.
function pendingPeers(review, judged, reviewsOf, fixes) {
  const pending = (r) => RS.verdictOf(r) === 'pending';
  const own = arr(reviewsOf.get(judged)).filter((r) => r.id !== review.id && pending(r));
  const again = fixes.filter((f) => arr(f.answers).includes(review.id)).flatMap((f) => arr(reviewsOf.get(f.id)).filter(pending));
  return [...own, ...again].map((r) => ({ id: r.id, holder: handBy(r) || (r.lease && r.lease.holder) || null }));
}

// The refuters a fix answers, one per reviewer, the newest answer first: [{ review, worker }]. Each re-reviews the fix. A hand-back that names no
// worker has none to ask.
function refutersOf(fix, byId) {
  const seen = new Set(), out = [];
  for (const id of arr(fix.answers).slice().reverse()) {
    const review = byId.get(id), worker = handBy(review);
    if (review && worker && !seen.has(worker)) { seen.add(worker); out.push({ review, worker }); }
  }
  return out;
}

// The claim key of a refuter's re-review: the first keeps the fix's own row, as a fix with one refuter always had; each further one is keyed by its
// refuted review's seq, which is no version of the fix (core/policy-steps.cjs pastVersion), so every refuter has a claim of their own.
const reReviewTrigger = (fix, i, review) => (i === 0 ? { table: 'task', id: fix.id, seq: Number(fix.seq) || 0 } : { table: 'task', id: fix.id, seq: Number(review.seq) || 0 });

// Whether a review of the fix is the refuter's own: handed back by them or leased to them. A fix with one refuter is re-reviewed by whoever the
// orchestrator chose, so this is asked only when it has several.
const byWorker = (review, worker) => handBy(review) === worker || (!!review.lease && review.lease.holder === worker);

// The re-reviews a done fix is owed: [{ trigger, worker, review_id, panel? }]. One refuter (or none recorded): the fix's own claim, owed until a review of the fix
// stands, whoever made it. Several: one per refuter, owed until that refuter's review exists or their claim finished (`steps`: the run's step log).
function reReviews(fix, root, byId, mine, steps) {
  const rs = refutersOf(fix, byId);
  if (rs.length < 2) {
    if (mine.length) return [];
    const review = rs.length ? rs[0].review : (root.review && byId.get(root.review.review_id)) || null;
    return [{ trigger: { table: 'task', id: fix.id, seq: Number(fix.seq) || 0 }, worker: handBy(review), review_id: review ? review.id : null }];
  }
  const finished = new Set(arr(steps).filter((s) => s.step === 're_review' && (s.outcome === 'done' || s.outcome === 'superseded')).map((s) => `${s.trigger_id}|${Number(s.trigger_seq) || 0}`));
  return rs.map(({ review, worker }, i) => ({ trigger: reReviewTrigger(fix, i, review), worker, review_id: review.id, panel: rs.length }))
    .filter((c) => !finished.has(`${c.trigger.id}|${c.trigger.seq}`) && !mine.some((r) => byWorker(r, c.worker)));
}

// The holding reviews of a work and its fixes, other than the one that decides, judged singly, newest first: a follow-up carries the should-fix
// findings of every one of them, and the reviewer who raised any of them is owed the finding's answer.
function otherHolders(x, byId, all, runId, PW) {
  const chain = new Set([x.id, ...all.filter((t) => t.repairs && t.run_id === runId && PW.rootOf(t, byId).id === x.id).map((t) => t.id)]);
  const at = (r) => Number(r.results && r.results.evaluated_at) || 0;
  return all.filter((r) => r.run_id === runId && RS.isReview(r) && r.state !== 'cancelled' && r.id !== (x.review && x.review.review_id)
    && arr(r.depends_on).length === 1 && chain.has(r.depends_on[0]) && RS.verdictOf(r) === 'holds').sort((a, b) => at(b) - at(a));
}

module.exports = { pendingPeers, reReviews, otherHolders, byWorker, handBy };
