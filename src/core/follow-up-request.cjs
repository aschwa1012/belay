'use strict';
// follow-up-request.cjs — the orchestrator's request for one more follow-up of a held review's should-fix findings, past the run's max_follow_ups.
// The limit is the default, not a wall: `task.fixFromReview { follow_up: true }` by the orchestrator, where the
// limit is used up and the work's plan makes follow-ups (`follow_up: 'plan'`), writes NO task. It writes a NEW VERSION of the review row with
// `results.follow_up_requests[<root work>]`, so the review's claim key (its current seq) moves and an earlier finished claim cannot shadow the request. Two readers
// use that one fact: the plan (run/policy-follow-up.cjs `owed`) makes the follow-up as for any other, and the cap check (methods-follow-up.cjs
// `checkCap`, in the turn that writes the follow-up) lets the one follow-up that names this review for this work past the limit. The request is used up by the
// follow-up that answers it, cancelled or not. The tree rule stays with follow-up-tree.cjs: a request waits for a clear tree, it never skips it.
// A review over several works is asked for, and answered, per work, as the plan counts it: one request per root work, each on the same review row.
// No table, column or index is added: `results` is the review's existing JSON column.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');

const KEY = 'follow_up_requests';
const namesReview = (t, id) => !!t.follows_up && (t.follows_up.review_id === id || (Array.isArray(t.follows_up.review_ids) && t.follows_up.review_ids.includes(id)));

// The requests on a review row, by root work.
const mapOf = (review) => (review && review.results && typeof review.results === 'object' && review.results[KEY] && typeof review.results[KEY] === 'object' ? review.results[KEY] : {});
// The request for `root` on a review row, or null.
const of = (review, root) => mapOf(review)[root] || null;
// Every request on the review row.
const list = (review) => Object.values(mapOf(review));
// The request whose write is the review row's current version, or null (the row is a review the orchestrator made, an evaluation, ...).
const latest = (review) => (review ? list(review).find((q) => Number(q.at) === Number(review.written_at)) || null : null);
// The row as the rest of belay should judge who wrote it: a request's version is judged by the version it replaced (`over`), never as an act of its own, so a request neither
// counts as the orchestrator acting nor hides an act the orchestrator made on the review before it.
const real = (review) => { const q = latest(review); return q && q.over ? { ...review, written_by: q.over.written_by, written_at: q.over.written_at, acted_by: q.over.acted_by } : review; };

// The follow-up of any state that answers the review for `root` (the findings are answered, or were and the follow-up was cancelled), or null. A review over several
// works is answered per work, as the plan counts it.
const answeredBy = (all, review, root) => {
  const many = Array.isArray(review.depends_on) && review.depends_on.length > 1;
  return all.find((t) => namesReview(t, review.id) && (!many || t.follows_up.root === root)) || null;
};

// The core's reading, in the turn that writes a follow-up: is the cap lifted for the follow-up of `root` that names `reviewId`? A request of this run, not yet used up.
function granted(E, runId, reviewId, root) {
  const r = rows.current(E.store, 'task', reviewId), q = r && of(r, root);
  return !!q && q.run_id === runId && !answeredBy(rows.currentAll(E.store, 'task'), r, root);
}

// The plan task `x` acts under, by the one definition the executor uses (run/policy-wakes.cjs policyOf): its own, else its work's when a policy step made it; null for a task
// whose plan was amended to null, and for a follow-up the orchestrator made by hand and never gave a plan. `policy_made` is the stamp task.list adds.
function planOf(E, x) {
  const made = require('./policy-stamp.cjs').policyMadeIds(E.store);
  const byId = new Map(rows.currentAll(E.store, 'task').map((t) => [t.id, { ...t, policy_made: made.has(t.id) }]));
  return require('../run/policy-wakes.cjs').policyOf(byId.get(x.id) || x, byId);
}

function willText(plan, root, rid) {
  const raisers = 'the reviewers who raised the findings re-check it';
  if (!plan.integrate) return `The plan merges nothing, so it makes one more follow-up of ${root} for review ${rid}'s should-fix findings as soon as that review holds: in a tree of its own, built by the plan's build step if it has one, otherwise assigned by you; ${raisers}.`;
  return `The plan makes one more follow-up of ${root} for review ${rid}'s should-fix findings once everything on the work's branch has merged with its checks passed and the work's review holds: in the work's tree, by the builder that wrote the work; ${raisers}, and it merges with the merged head re-checked. If something on the branch never merges, the request waits and the run's closing report names it.`;
}

// `c`: { review, judged, root (id), rootRow, cap, used, findings (should-fix findings the review lists for the judged task), args }. -> the answer. Asked twice it answers
// the first request and says so. Everything is checked before anything is written; one write.
function ask(E, caller, c) {
  const rid = c.review.id;
  // The plan the executor reads for this chain: the work's, or for a follow-up (or a fix of one) its own. A follow-up the plan made is stepped on under the work's plan, unless
  // it was amended to no plan; one the orchestrator made by hand only if it was later given a plan of its own.
  const fuId = require('./methods-follow-up.cjs').followUpOf(E, c.judged), fu = fuId && rows.current(E.store, 'task', fuId);
  const byHand = !!fu && !require('./policy-stamp.cjs').byPolicy(E.store, 'task', fuId);
  const plan = planOf(E, fu || c.rootRow);
  const limit = `work ${c.root} already has ${c.used} follow-up${c.used === 1 ? '' : 's'} and this run's max_follow_ups is ${c.cap}`;
  if (caller.role !== 'orchestrator') throw err('E_ROLE', 'only the orchestrator asks for a follow-up past max_follow_ups; call as the orchestrator', { review_id: rid });
  const detail = { task_id: c.judged.id, root: c.root, used: c.used, max_follow_ups: c.cap };
  // The plan steps on the work and on the follow-ups it made itself, not on a follow-up the orchestrator made by hand (or a fix of one) unless that was given a plan: a request on its review would never be carried out.
  if (fu && !plan) {
    throw err('E_FOLLOW_UPS', `${limit}; nothing was written, and follow-up ${fuId} (task ${c.judged.id} belongs to it) ${byHand ? 'was made by you with no plan' : 'has no plan (it was amended to none)'}, so the plan does not step on it and a request would not be carried out. Give it a plan with task_create amend (policy) and ask again, make the work yourself with task_create (it is not counted against max_follow_ups), or leave the findings open`, detail);
  }
  if (!plan || plan.follow_up !== 'plan') throw err('E_FOLLOW_UPS', `${limit}; nothing was written, and the work's plan does not make follow-ups, so a request would not be carried out. Use task_create for work that should not be counted, or leave the findings open`, detail);
  if (!c.findings) throw err('E_ARGS', `review ${rid} lists no should-fix finding for task ${c.judged.id}, so there is nothing to ask a follow-up for; to work something else, task_create a task and drive it yourself`, { review_id: rid });
  if (['spec', 'acceptance', 'files_owned', 'id'].some((k) => c.args[k] !== undefined)) throw err('E_ARGS', "a follow-up requested past the limit carries no spec, acceptance, files_owned or id: the plan writes it from the review's findings; call again with only review_id and follow_up", { review_id: rid });
  const out = E.store.tx(() => {
    const review = rows.current(E.store, 'task', rid); // read again in the write's turn: two calls meet here one after the other
    const was = of(review, c.root), answered = answeredBy(rows.currentAll(E.store, 'task'), review, c.root); // answered first: a request a (cancelled) follow-up already answered is not still waiting
    if (was && !answered) return { row: review, request: was, existing: true };
    if (answered) throw err('E_PRECONDITION', `the findings of review ${rid} for work ${c.root} are already answered by follow-up ${answered.id} (${answered.state}); nothing was requested. A follow-up is not made twice for the same findings; to have them worked differently, task_create a task`, { review_id: rid, follow_up: answered.id, state: answered.state });
    const prior = latest(review); // stacked requests keep pointing at the last version that was not a request
    const over = prior && prior.over ? prior.over : { written_by: review.written_by, written_at: review.written_at, acted_by: review.acted_by == null ? null : review.acted_by };
    const request = { at: Date.now(), by: E.writtenBy(caller), run_id: caller.run_id, task_id: c.judged.id, root: c.root, findings: c.findings, over };
    const row = rows.append(E.store, 'task', { ...review, results: { ...(review.results && typeof review.results === 'object' ? review.results : {}), [KEY]: { ...mapOf(review), [c.root]: request } }, acted_by: null, trigger: null }, E.writtenBy(caller), request.at);
    return { row, request, existing: false };
  });
  E.noteWrite();
  return {
    follow_up_requested: { review_id: rid, ...out.request },
    ...(out.existing ? { existing: true } : {}),
    max_follow_ups: c.cap, follow_ups_used: c.used, follow_ups_left: 0,
    needed: `${limit}; a follow-up past it is made only on your request, which is now recorded on review ${rid}`,
    will: `${out.existing ? 'Already requested. ' : ''}Nothing was made now and max_follow_ups (${c.cap}) is unchanged. ${willText(plan, c.root, rid)}`,
  };
}

// The results of a re-evaluation of `review` (task.evaluate rewrites `results` whole): the requests on it outlive the evaluation.
const carry = (review, results) => (review && review.results && review.results[KEY] ? { ...results, [KEY]: review.results[KEY] } : results);

module.exports = { ask, granted, of, list, real, answeredBy, carry, KEY };
