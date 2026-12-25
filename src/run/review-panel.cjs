'use strict';
// review-panel.cjs — a work that several reviewers judge at once (a panel): the facts the plan's steps need about the others. The derived state
// (core/review-state.cjs) already holds the rule: the work holds only when every review of any live member of its chain holds, one unanswered refutation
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

// The entry a `review` step row was made for: a panel's claim on the work at an entry, or a single step's claim on the work (entry 0). null for any other row.
const entryIndex = (s, x) => {
  if (s.step !== 'review') return null;
  if (s.trigger_table === 'task' && s.trigger_id === x.id) return 0;
  const p = `${x.id}|review|`;
  if (s.trigger_table !== 'run' || !String(s.trigger_id).startsWith(p)) return null;
  const k = parseInt(String(s.trigger_id).slice(p.length), 10);
  return Number.isInteger(k) ? k : null;
};
const refOf = (s) => String(s.row_ref || '').replace(/^task:/, '');

// The review steps a work is owed, from the ONE place that says how many: { kind, list }, where `list` is the reviewers whose findings a follow-up carries (several raisers), else the
// plan's entries (a list of two or more), else one step. `reviewItems` makes one step per member and the floor (`shortOf`) asks as many different reviewers, so they cannot drift.
function shape(plan, raisers = []) {
  const { entries } = require('../core/review-entries.cjs');
  const es = entries(plan && plan.review);
  if (raisers.length > 1) return { kind: 'raisers', list: raisers, es };
  if (es.length > 1) return { kind: 'entries', list: es, es };
  return { kind: 'single', list: [null], es };
}
// The worker a member of `shape(...).list` is for (a raiser, or the worker the entry names); null for a spawning entry.
const namedBy = (m) => (typeof m === 'string' ? m : m ? m.worker || (m.spawn && m.spawn.worker_id) || null : null);

// The review steps a done work is owed, one per reviewer of a panel: [{ rv, cfg, k, panel, trigger, sat, served }]. `rv`: the reviewer who raised a follow-up's findings, who re-checks it
// (`raisers`: every one, the first being the deciding review's); `cfg`: the plan's entry that backs the step (the raiser's fallback). Several raisers, or a plan that lists several
// reviewers, make a panel: one claim each, on the work at its entry AND the plan's revision, so an amend takes an entry whose step ended without a live review again, as it does a
// single step (whose key is the work's own row, which an amend moves). A single step keeps the work's own row. `mine`: the reviews the work has (not cancelled); `steps`: the run's step log.
function reviewItems(x, plan, raisers, mine = [], rev = 0, steps = []) {
  const { kind, list, es } = shape(plan, raisers);
  if (kind === 'single') return [{ rv: raisers[0] || null, cfg: es[0], k: 0, panel: false, trigger: { table: 'task', id: x.id, seq: Number(x.seq) || 0 } }];
  const key = (k) => ({ table: 'run', id: `${x.id}|review|${k}@${Number(rev) || 0}`, seq: 0 });
  const items = kind === 'raisers'
    ? list.map((w, k) => ({ rv: w, cfg: es[k] || es[0], k, panel: true, trigger: key(k), alternatives: es, exclude: [...list, handBy(x)].filter(Boolean) }))
    : list.map((e, k) => ({ rv: null, cfg: e, k, panel: true, trigger: key(k) }));
  // An entry is served by a live review its own step made (a cancelled review serves nothing), and by a review the orchestrator made BY that entry's reviewer.
  const live = new Set(mine.map((r) => r.id));
  const served = new Set(arr(steps).filter((s) => s.outcome === 'done' && live.has(refOf(s))).map((s) => entryIndex(s, x)).filter((k) => k !== null));
  const sat = handSatisfied(items, mine);
  return items.map((it) => ({ ...it, sat, served }));
}

// The worker that holds a review: who handed it back, else who leases it; null while nobody has it.
const holderOf = (r) => handBy(r) || (r.lease && r.lease.holder) || null;

// The entries a review the orchestrator made stands for: only the entry of the reviewer it is made by. A hand review by anyone else is an EXTRA review of the work: it takes no listed
// entry's place, before or after the steps ran (a listed reviewer leaves only through an amend), and the work holds only when it holds too. A review the orchestrator made with a
// review step of its own that names its worker is that worker's only UNTIL someone holds it (`intendedWorker`; a pass that hands out both makes no second review): once it has a holder, the holder
// decides (a listed holder serves its own entry, an unlisted one is an extra review), and the entry of the worker it named is made by its own step again. -> Set of k.
function handSatisfied(items, mine) {
  const hand = mine.filter((r) => !r.policy_made), used = new Set(), sat = new Set();
  for (const it of items) {
    const w = namedBy(it.rv || it.cfg);
    const m = w && hand.find((r) => !used.has(r.id) && (byWorker(r, w) || (!holderOf(r) && require('../core/review-made.cjs').intendedWorker(r) === w)));
    if (m) { used.add(m.id); sat.add(it.k); }
  }
  return sat;
}

// Whether a panel's review step is owed: no live review its own step made serves it, and no review of its reviewer's own making stands for it. An ended claim is no review: the executor
// takes nothing under it, and the readers say so (build-gate.cjs claimBlock) until an amend moves the key.
const stepOwed = (it) => !it.sat.has(it.k) && !it.served.has(it.k);

// The entry of the plan that backs the review held by `worker`: the entry whose step made a review that worker holds (found through the step log), else the entry that names it, else
// none (a single entry is always the one). Never a guess at the first entry: a replacement of a listed reviewer is made from ITS entry. A review nobody holds (the death of its reviewer
// released the lease) is the worker's its step gave it to.
function entryOf(plan, steps, tasks, worker) {
  const { entries } = require('../core/review-entries.cjs');
  const es = entries(plan.review);
  if (es.length < 2) return es[0] || null;
  const byId = new Map(arr(tasks).map((t) => [t.id, t]));
  for (const s of arr(steps)) {
    if (s.step !== 'review' || s.outcome !== 'done') continue;
    const r = byId.get(refOf(s));
    const prefix = r && r.depends_on && r.depends_on.length === 1 ? `${r.depends_on[0]}|review|` : null;
    const k = prefix && s.trigger_table === 'run' && String(s.trigger_id).startsWith(prefix) ? parseInt(String(s.trigger_id).slice(prefix.length), 10) : null;
    if (k !== null && es[k] && (handBy(r) === worker || (r.lease && r.lease.holder === worker) || (r.state === 'open' && !holderOf(r) && s.worker_id === worker))) return es[k];
  }
  return es.find((e) => e.worker === worker || (e.spawn && e.spawn.worker_id === worker)) || null;
}

// The reviewers, by distinct worker, that serve the work's places: a worker counts when a review of THE WORK ITSELF is theirs (made by a plan step, or by the orchestrator for a reviewer
// `named` by the plan) and their newest answer on the work or on one of its fixes holds, judged for this work (a review of several tasks speaks per task). A review of a fix serves no
// place of the work, and an extra review by an unlisted reviewer serves none. -> Set.
function holders(x, byId, PW, named) {
  const RT = require('./review-trigger.cjs');
  const chain = new Set([x.id]);
  for (const t of byId.values()) if (t.repairs && t.state !== 'cancelled' && PW.rootOf(t, byId).id === x.id) chain.add(t.id);
  const who = (r) => handBy(r) || (r.lease && r.lease.holder) || r.id;
  const newest = new Map(), own = new Set();
  for (const r of byId.values()) {
    if (!RS.isReview(r) || r.state === 'cancelled' || !arr(r.depends_on).some((d) => chain.has(d))) continue;
    const v = RS.verdictOf(RT.viewOf(r, x, byId, PW.rootOf));
    if (v === 'pending') continue;
    const w = who(r), at = Number(r.results && r.results.evaluated_at) || 0;
    if (!newest.has(w) || at >= newest.get(w).at) newest.set(w, { at, holds: v === 'holds' });
    if (arr(r.depends_on).includes(x.id) && (r.policy_made || named.has(w))) own.add(w);
  }
  return new Set([...own].filter((w) => newest.get(w).holds));
}

// The floor under a plan that lists reviewers, whatever the claims say: the work holds for a merge only when as many different reviewers hold it as it has review steps (`shape`).
// -> { need, have } when short, else null.
// `missing`: the listed workers (or raisers) with no holding review; `open`: the entries that name no worker (a spawn), for the readers' remedy.
function shortOf(x, plan, byId, PW) {
  const { kind, list } = shape(plan, raisersFor(x, plan, byId));
  if (kind === 'single') return null;
  const names = list.map(namedBy).filter(Boolean);
  const held = holders(x, byId, PW, new Set(names));
  return held.size < list.length ? { need: list.length, have: held.size, kind, who: names, missing: names.filter((w) => !held.has(w)), open: list.length - names.length } : null;
}

// The reviewers whose findings a follow-up carries and who re-check it: only under a plan that LISTS reviewers. A single review step re-checks it by the deciding raiser alone, as on the line.
function raisersFor(x, plan, byId) {
  const FUP = require('./policy-follow-up.cjs');
  if (require('../core/review-entries.cjs').entries(plan && plan.review).length > 1) return FUP.raisers(x, byId);
  const one = FUP.raiser(x, byId);
  return one ? [one] : [];
}

// The entries of a panel whose review the OPERATOR cancelled, as the exceptions a failed entry is (policy-wakes.cjs reads them with the step log's): the orchestrator is woken and the work halts
// until it amends the plan or makes the review. A review the orchestrator cancelled itself is its own act and wakes nobody (a single step's cancelled review is just as quiet).
function cancelledEntries(steps, byId, runId) {
  const out = [];
  for (const s of arr(steps)) {
    if (s.run_id !== runId || s.step !== 'review' || s.outcome !== 'done' || s.trigger_table !== 'run' || !s.task_id) continue;
    const r = byId.get(refOf(s)), k = entryIndex(s, { id: s.task_id });
    if (!r || r.state !== 'cancelled' || r.written_by !== 'operator' || k === null) continue;
    out.push({ ...s, outcome: 'exception', finished_at: Number(r.written_at) || 0, error: `entry ${k}'s review ${r.id} was cancelled by the operator: amend the plan's review list or make the review` });
  }
  return out;
}

module.exports = { raisersFor, namedBy, holderOf, reviewItems, stepOwed, entryOf, shortOf, cancelledEntries, pendingPeers, reReviews, otherHolders, byWorker, handBy };
