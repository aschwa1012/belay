'use strict';
// review-state.cjs — where a piece of work stands with its reviewers, derived from the task rows and never stored (ADR 0060).
// A work task is `done` when its own checks pass; whether its review held is this separate fact. The work is the chain of the
// original task and its fix tasks (`repairs`), and its reviews' decisions, by when each was made, decide. No git and no write:
// task.list and task.get call it on whatever store they read.

const rows = require('./rows.cjs');
const RV = require('./review-verdicts.cjs');

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const verdictCheck = (t) => (t.results && Array.isArray(t.results.checks) ? t.results.checks : []).find((c) => c && c.kind === 'verdict');

// What a review's last evaluation said: `holds` (it is done), `refuted` (an executable verdict that failed), else `pending`.
function verdictOf(r) {
  if (r.state === 'done') return 'holds';
  if (r.results && r.results.stale) return 'pending'; // ADR 0061: judged under an acceptance since amended, so not a verdict
  const v = verdictCheck(r);
  return v && v.executable === true && v.passed === false ? 'refuted' : 'pending';
}

// Built once per read: each task's creation (its first row's seq and time), the reviews by the task they judge, the fixes by the work
// they repair, and each run's fix cap.
function index(store, tasks, integrations) {
  // SQLite takes the bare written_at from the row MIN(seq) chose: the first row's.
  const born = new Map(store.p('SELECT id, MIN(seq) AS s, written_at AS at FROM task GROUP BY id').all().map((r) => [r.id, { s: r.s, at: Number(r.at) }]));
  const reviewsOf = new Map(), fixesOf = new Map(), followsOf = new Map();
  // A fix the plan made for a merge conflict is counted apart from the fix rounds (conflict-fix.cjs).
  const CF = require('./conflict-fix.cjs');
  const intState = new Map((integrations || require('./integration-state.cjs').newestFirst(store)).map((r) => [r.id, r.state]));
  const conflictIds = CF.conflictIds(store, (iid) => intState.get(iid));
  // The fixes a policy step wrote: the stamp is on a task's FIRST version only, a later (evaluated, leased) version carries none.
  let policyMade = new Set();
  try { policyMade = new Set(store.p('SELECT t.id AS id FROM task t JOIN (SELECT id, MIN(seq) AS m FROM task GROUP BY id) x ON t.seq = x.m WHERE t.acted_by = \'policy\' AND t.repairs IS NOT NULL').all().map((r) => r.id)); } catch { /* an old store without the column */ }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const askIds = require('./commit-fix.cjs').fixAskIds(store, (id) => byId.get(id)); // the ask to commit a fix, which is no round of its own (commit-fix.cjs)
  // The work a chain of fixes began from: a fix of a fix counts its round on the original work, as the review reads it.
  const rootOf = (t) => { for (let n = 0; t.repairs && byId.has(t.repairs) && n < 100; n++) t = byId.get(t.repairs); return t.id; };
  // A cancelled review judged nothing; a cancelled fix still spent its round, as task.create counts it.
  for (const t of tasks) {
    if (isReview(t)) {
      if (t.state === 'cancelled') continue;
      for (const d of t.depends_on || []) (reviewsOf.get(d) || reviewsOf.set(d, []).get(d)).push(RV.viewFor(t, d, byId)); // a review that handed back a verdict for each task reads, for each, as that task's own
    } else if (t.follows_up && t.follows_up.root) (followsOf.get(t.follows_up.root) || followsOf.set(t.follows_up.root, []).get(t.follows_up.root)).push(t); // ADR 0064: counted by its own cap, never a fix
    else if (t.repairs) { const r = rootOf(t); (fixesOf.get(r) || fixesOf.set(r, []).get(r)).push(t); }
  }
  const runs = rows.currentAll(store, 'run');
  const HC = require('./hard-cap.cjs'); // only a cap the user declared is a cap; the default one nobody set is a notice (hard-cap.cjs)
  const caps = new Map(runs.map((r) => [r.id, HC.declared(r)]));
  const capSource = new Map(runs.map((r) => [r.id, HC.declared(r) == null ? null : (r.fix_hard_cap_source || null)]));
  const defaultCaps = new Map(runs.map((r) => [r.id, HC.defaulted(r)]));
  const notice = new Map(rows.currentAll(store, 'run').map((r) => [r.id, r.max_fix_rounds == null ? null : Number(r.max_fix_rounds)]));
  const followCaps = new Map(runs.map((r) => [r.id, r.max_follow_ups == null ? null : Number(r.max_follow_ups)]));
  const conflictCaps = new Map(runs.map((r) => [r.id, CF.maxOf(r)]));
  return { born, rootOf, reviewsOf, fixesOf, followsOf, caps, capSource, defaultCaps, notice, followCaps, byId, conflictIds, askIds, policyMade, conflictCaps };
}
const isAsk = (ix, id) => !!ix.askIds && ix.askIds.has(id);

const decidedAt = (r) => Number(r.results && r.results.evaluated_at) || 0;
const latest = (xs, at) => xs.reduce((a, b) => (at(b) > at(a) ? b : a));

// The refutations a fix answers: the review ids task.fixFromReview recorded on it (`answers`), else, for a fix written before
// the field, the refutations of the task it depends on decided strictly before it was made (a tie in milliseconds is not an
// answer, the conservative side). A cancelled fix answers nothing.
function answersOf(fix, ix) {
  if (fix.state === 'cancelled') return [];
  if (Array.isArray(fix.answers)) return fix.answers;
  const born = ix.born.get(fix.id).at;
  return (fix.depends_on || []).flatMap((d) => ix.reviewsOf.get(d) || []).filter((r) => verdictOf(r) === 'refuted' && decidedAt(r) < born).map((r) => r.id);
}

const handBy = (t) => (t && t.handoff && typeof t.handoff.by === 'string' ? t.handoff.by : null);

// A refutation is answered only by a decision (holds or refuted) on a review of a fix, not cancelled, that answers it. A later
// holds on the same work never answers it: with a panel, a refutation stands until a fix for it has been reviewed.
// A fix that answers several refutations is answered once per decided review of the fix: each refutation by the review of its own
// reviewer when there is one, else by one that is left. One refutation takes any decided review of the fix, as it always did.
function answered(r, fixes, ix) {
  return fixes.some((f) => {
    const mine = answersOf(f, ix);
    if (!mine.includes(r.id)) return false;
    const decided = (ix.reviewsOf.get(f.id) || []).filter((x) => verdictOf(x) !== 'pending');
    const refs = mine.map((id) => ix.byId.get(id)).filter((x) => x && verdictOf(x) === 'refuted');
    if (refs.length < 2) return decided.length > 0;
    const left = decided.slice();
    const take = (pred) => { const i = left.findIndex(pred); return i < 0 ? null : left.splice(i, 1)[0]; };
    const got = new Map(refs.map((x) => [x.id, handBy(x) ? take((d) => handBy(d) === handBy(x)) : null]));
    for (const x of refs) if (!got.get(x.id)) got.set(x.id, take(() => true));
    return !!got.get(r.id);
  });
}

// Which review decides:
// 1. a refutation not answered (above) wins, the latest decided such one, over any holds;
// 2. else a review not decided yet that is of any live member of the chain, or was made after the latest decision (waitingOf): pending,
//    a judgement is under way: with several reviews, a holds beside one that has not answered is not a hold;
// 3. else the latest decision (by when it was made, not when the review was created); else (no review decided) pending.
// Before all three (ADR 0061): a review whose results went stale under an amend is being judged again, so it decides, pending,
// and an older holds does not.
// The reviews not decided yet that keep the work from holding: those of any live member of its chain (the work or a fix not cancelled),
// whenever they were made, so a fix landing never drops a second review the orchestrator made; and any made after the latest decision.
// A cancelled review is not in `reviews`.
function waitingOf(reviews, ix, live) {
  const decided = reviews.filter((r) => verdictOf(r) !== 'pending');
  const last = decided.length ? latest(decided, decidedAt) : null;
  return reviews.filter((r) => verdictOf(r) === 'pending' && ((r.depends_on || []).some((d) => live.includes(d)) || !last || ix.born.get(r.id).at > decidedAt(last)));
}

function deciding(reviews, fixes, ix, live) {
  const stale = reviews.filter((r) => r.state !== 'done' && r.results && r.results.stale);
  if (stale.length) return latest(stale, (r) => ix.born.get(r.id).s);
  const decided = reviews.filter((r) => verdictOf(r) !== 'pending');
  const open = decided.filter((r) => verdictOf(r) === 'refuted' && !answered(r, fixes, ix));
  if (open.length) return latest(open, decidedAt);
  const waiting = waitingOf(reviews, ix, live);
  if (waiting.length) return latest(waiting, (r) => ix.born.get(r.id).s);
  return decided.length ? latest(decided, decidedAt) : latest(reviews, (r) => ix.born.get(r.id).s);
}

// `{ state: holds|refuted|pending, review_id, rounds, rounds_left, fix_rounds_used, max_fix_rounds, fix_hard_cap, fix_hard_cap_left, ... }` for a work task or one of its fixes, from the review
// over the chain that decides (deciding); null for work no review has named (a review task, unless something reviews it).
//   rounds           the fix tasks made for the work (every run)
//   fix_rounds_used  the fix tasks this run made for it (a merge-conflict fix is not one)
//   max_fix_rounds   the limit that stops the plan and wakes the orchestrator: the run's lever held to the hard cap; 2 when the run states neither; else the hard cap
//   rounds_left      max_fix_rounds minus fix_rounds_used, never a number from the hard cap: `refuted` with 0 left is work whose review failed with no planned fix round to spend
//   fix_hard_cap     (null for none) the cap the user DECLARED: the separate refusal past which no fix task can be made at all; fix_hard_cap_left is what remains of it.
//                    The default cap of a run nobody gave one is not a cap: `fix_default_cap` names it (the fixes made past it are `pastDefault`, which needs no review)
// The work a follow-up count belongs to: a follow-up's recorded root, reached through the repairs chain of a fix of it; else the task itself.
function capRoot(task, ix) {
  let t = task;
  for (let n = 0; t.repairs && n < 100; n++) { const next = ix.byId.get(t.repairs); if (!next) break; t = next; }
  return t.follows_up && t.follows_up.root ? t.follows_up.root : t.id;
}

// Whether a follow-up counts against max_follow_ups: every one but a cancelled one. A cancelled follow-up is not done and is never merged as itself afterwards: it was withdrawn,
// and the cap bounds the follow-ups that stand. The one definition: the refusal (methods-follow-up.cjs usedFor) and `follow_ups_left` here both read it.
const followCounts = (f) => f.state !== 'cancelled';

const DEFAULT_MAX_FIX_ROUNDS = 2; // as policy-rounds.cjs: a run that states neither lever is bounded at 2

// Where the reviews that count stand, when some does not hold and there are two or more: { of, holds, pending?, refuted? }, the ids of the ones that do not
// hold. A refutation whose fix is being re-reviewed is stood for by that re-review. A work with one review has none of this: the derived state says where it stands.
function panelOf(reviews, fixes, ix, live) {
  const pending = waitingOf(reviews, ix, live);
  const reReviewed = (r) => fixes.some((f) => answersOf(f, ix).includes(r.id) && (ix.reviewsOf.get(f.id) || []).some((x) => verdictOf(x) === 'pending'));
  const refuted = reviews.filter((r) => verdictOf(r) === 'refuted' && !answered(r, fixes, ix) && !reReviewed(r));
  const holds = reviews.filter((r) => verdictOf(r) === 'holds');
  if (!pending.length && !refuted.length) return null;
  if (pending.length + refuted.length + holds.length < 2) return null;
  const out = { of: pending.length + refuted.length + holds.length, holds: holds.length };
  if (pending.length) out.pending = pending.map((r) => r.id);
  if (refuted.length) out.refuted = refuted.map((r) => r.id);
  return out;
}

// The newest done fix the orchestrator made by hand (task.create with `repairs`: no plan step wrote it, it answers no refutation) that no review
// has judged, when no later live member of the chain that shares its tree has a review; else null. Its commits are on the branch but no verdict covers them.
// A review of a later fix judged that fix's branch: it covers an older member only when the commits were in that branch when the review was made: the same repository and
// branch (review-cover.cjs keyOf) AND the older member was evaluated done (`results.evaluated_at`) before the covering review was created (its first row's time). Both
// times are written by the core, never by a worker, and one branch is one worktree, so a hand fix done before the review existed was in the tree the review was given;
// one done after it was not. A member in a tree of its own is unreviewed. A member with no belay branch of its own has nothing to merge and is covered as before.
function unreviewedFix(fixes, ix, live) {
  // "Answers no refutation" reads the recorded `answers` only: a task_create fix has none, and the legacy inference from `depends_on` (answersOf) would call a
  // hand fix that depends on the work an answer. A row a policy step wrote is excluded by its first row (ix.policyMade), never by the current row's acted_by.
  const mine = (f) => f.state === 'done' && live.includes(f.id) && !(ix.policyMade && ix.policyMade.has(f.id)) && !(ix.conflictIds && ix.conflictIds.has(f.id)) && !(Array.isArray(f.answers) && f.answers.length);
  const reviewed = (f) => (ix.reviewsOf.get(f.id) || []).length > 0;
  const keyOf = require('./review-cover.cjs').keyOf;
  const doneAt = (f) => Number(f.results && f.results.evaluated_at) || 0;
  const madeAt = (f) => Math.max(0, ...(ix.reviewsOf.get(f.id) || []).map((r) => (ix.born.get(r.id) || {}).at || 0)); // when the newest review of the member was created
  const covers = []; // { key, at }: the tree of a newer live member that has a review, and when its newest review was created
  for (let i = fixes.length - 1; i >= 0; i--) {
    const f = fixes[i];
    if (!live.includes(f.id)) continue;
    if (reviewed(f)) { covers.push({ key: keyOf(f), at: madeAt(f) }); continue; } // a review of a newer member covers the older ones in its tree
    const k = keyOf(f);
    if (mine(f) && !covers.some((c) => k == null || (c.key === k && doneAt(f) < c.at))) return f.id;
  }
  return null;
}

function ofTask(task, ix) {
  const root = ix.rootOf(task);
  const fixes = (ix.fixesOf.get(root) || []).slice().sort((a, b) => ix.born.get(a.id).s - ix.born.get(b.id).s);
  const reviews = [root, ...fixes.map((f) => f.id)].flatMap((id) => ix.reviewsOf.get(id) || []);
  if (!reviews.length) return null;
  const live = [root, ...fixes.map((f) => f.id)].filter((id) => ix.byId.get(id) && ix.byId.get(id).state !== 'cancelled');
  const last = deciding(reviews, fixes, ix, live);
  const runId = fixes.length ? fixes[fixes.length - 1].run_id : task.run_id;
  const cap = ix.caps.has(runId) ? ix.caps.get(runId) : null;
  const isCf = (id) => !!ix.conflictIds && ix.conflictIds.has(id);
  const used = fixes.filter((f) => f.run_id === runId && !isCf(f.id) && !isAsk(ix, f.id)).length; // fix rounds: a conflict fix is not one, nor is the ask to commit a fix
  const conflictUsed = fixes.filter((f) => f.run_id === runId && isCf(f.id)).length;
  const conflictCap = ix.conflictCaps && ix.conflictCaps.has(runId) ? ix.conflictCaps.get(runId) : null;
  const stated = ix.notice.has(runId) ? ix.notice.get(runId) : null;
  const limit = stated != null ? (cap != null ? Math.min(stated, cap) : stated) : (cap == null ? DEFAULT_MAX_FIX_ROUNDS : cap); // what stops the plan: the run's max_fix_rounds (no more than the hard cap), else 2 when there is no hard cap, else the hard cap
  const out = { state: verdictOf(last), review_id: last.id, rounds: fixes.filter((f) => !isCf(f.id) && !isAsk(ix, f.id)).length, rounds_left: Math.max(0, limit - used), fix_hard_cap_left: cap == null ? null : Math.max(0, cap - used), fix_rounds_used: used, conflict_rounds_used: conflictUsed, max_conflict_rounds: conflictCap, conflict_rounds_left: conflictCap == null ? null : Math.max(0, conflictCap - conflictUsed), max_fix_rounds: limit, fix_hard_cap: cap, fix_hard_cap_source: ix.capSource ? ix.capSource.get(runId) || null : null };
  const panel = panelOf(reviews, fixes, ix, live);
  if (panel) out.panel = panel;
  // Only when the earlier hold is the one thing that would have let the work through: a refutation or a review still out already stops it, and
  // the plan's own fix or the wait for that review carries on without a second reason on top.
  const uf = out.state === 'holds' ? unreviewedFix(fixes, ix, live) : null;
  if (uf) { out.unreviewed_fix = uf; out.state = 'pending'; } // no review has seen that fix: the earlier hold does not cover it
  // The default hard cap nobody set refuses nothing; the run's default is named here, the fixes past it by pastDefault.
  const dflt = ix.defaultCaps && ix.defaultCaps.has(runId) ? ix.defaultCaps.get(runId) : null;
  if (dflt != null) out.fix_default_cap = dflt;
  // ADR 0064 decision 6: follow-ups sit beside the fix rounds, never in them. They count against the root work's cap, so a follow-up's
  // own view (and a fix of it) reads the same allowance as the work's.
  const fRoot = capRoot(task, ix);
  const follows = ((ix.followsOf && ix.followsOf.get(fRoot)) || []).slice().sort((a, b) => ix.born.get(a.id).s - ix.born.get(b.id).s);
  const fRun = follows.length ? follows[follows.length - 1].run_id : runId;
  const fCap = ix.followCaps && ix.followCaps.has(fRun) ? ix.followCaps.get(fRun) : null;
  if (follows.length) out.follow_ups = follows.map((f) => ({ id: f.id, state: f.state }));
  if (follows.length || (fCap != null && out.state === 'holds')) out.follow_ups_left = fCap == null ? null : Math.max(0, fCap - follows.filter((f) => f.run_id === fRun && followCounts(f)).length);
  if (fRoot !== root) out.follow_ups_count_against = fRoot;

  return out;
}

// The fixes a root work task has past the default hard cap nobody set, from the fix rows alone (no review needed): { fix_default_cap, fix_past_default_cap } or {}.
function pastDefault(task, ix) {
  if (task.repairs || ix.rootOf(task) !== task.id) return {};
  const fixes = (ix.fixesOf.get(task.id) || []).slice().sort((a, b) => ix.born.get(a.id).s - ix.born.get(b.id).s);
  const runId = fixes.length ? fixes[fixes.length - 1].run_id : task.run_id;
  const dflt = ix.defaultCaps && ix.defaultCaps.has(runId) ? ix.defaultCaps.get(runId) : null;
  const isCf = (id) => !!ix.conflictIds && ix.conflictIds.has(id);
  const used = fixes.filter((f) => f.run_id === runId && !isCf(f.id) && !isAsk(ix, f.id)).length;
  return dflt != null && used > dflt ? { fix_default_cap: dflt, fix_past_default_cap: used - dflt } : {};
}

module.exports = { index, ofTask, pastDefault, verdictOf, answersOf, isReview, followCounts };
