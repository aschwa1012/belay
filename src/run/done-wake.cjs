'use strict';
// done-wake.cjs — "implementation done", the plan-first run's one routine wake (ADR 0074 amendment 4). Under a plan the orchestrator is woken on
// exceptions only; when every planned task has gone the whole way, belay says so once, and the digest of its steps follows the wake. Derived
// from the policy watcher's snapshot of the poll (no read of its own), from store rows only, never from a worker's words.
//
// Done, exactly: the run has at least one planned work task (a task under a plan that is neither a fix, a follow-up nor a review), and
//   1. every task of the run that is not cancelled is `done`, except a review a fix round has settled: one that judged a work whose current
//      decision is a later review (a refuted review stays `released` when the re-review is a new task);
//   2. every planned work task whose plan has `review` has a review that holds, and every one whose plan has `integrate` is merged;
//   3. when any plan integrates: the newest integration into the run's own branch (`belay/integrate/<run>`) is merged and its checks did not
//      fail; `passed: null` (a merge with `evaluate: false`) is done with the wake saying the checks were not run. A plan that integrates
//      nothing needs no integration, and the wake says nothing was merged;
//   4. no exception halts a task, no policy step is due on these rows, and no claim is still `started`.
// The key is the newest integration's id and head with a hash of the run's task ids (no integration: the hash alone): the same state sends it once;
// a later fix, merge or added task sends a new one, and a cleanup write that only moves row seqs sends nothing.

const { due } = require('./policy-exec.cjs');
const PW = require('./policy-wakes.cjs');

const DS = require('./done-summary.cjs');
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const short = (s) => (s ? String(s).slice(0, 12) : '?');
const answeredBy = (all, R, work) => all.some((u) => u.follows_up && (u.follows_up.review_id === R.id || (Array.isArray(u.follows_up.review_ids) && u.follows_up.review_ids.includes(R.id))) && (!work || !Array.isArray(R.depends_on) || R.depends_on.length < 2 || u.follows_up.root === work.id)); // a review over several tasks is answered per work

// A review task that is not `done` but settled: it carries an evaluated verdict, and the work it judged (through its fixes) is now decided by
// another review. A review with no verdict yet, or the one that decides, is not settled.
function settled(r, byId) {
  if (r.state === 'done') return true;
  if (!(r.results && (r.results.trigger === 'release' || require('../core/review-verdicts.cjs').byHand(r)) && r.results.evaluated_at != null)) return false;
  const judged = (Array.isArray(r.depends_on) ? r.depends_on : []).map((id) => byId.get(id));
  if (!judged.length || judged.some((j) => !j)) return false;
  return judged.every((j) => { const root = PW.rootOf(j, byId); return root.state === 'cancelled' || j.state === 'cancelled' || ((require('../core/review-verdicts.cjs').mapOf(r) || {})[j.id] || {}).verdict === 'holds' || !!(root.review && root.review.review_id && root.review.review_id !== r.id); }); // every task it judged is cancelled (it needs no verdict), held by it (a verdict for each task), or decided by another review
}

// The should-fix findings a held review left with no follow-up, one entry per work: { id, n, review }, and `titles` when asked (the closing report quotes them,
// done-read.cjs; the done record never holds them). `tasks`: the run's tasks that are not cancelled.
function shouldFixOf(all, tasks, byId, titles = false) {
  const RW = require('./review-wake.cjs'), RT = require('./review-trigger.cjs');
  return tasks.filter((t) => !isReview(t) && !t.repairs && PW.policyOf(t, byId)).map((t) => { /* the work and its follow-ups */ const R = byId.get(t.review && t.review.review_id); const f = R ? RW.reviewOf(RT.viewOf(R, t, byId, PW.rootOf)) : null; return f && f.should_fix.n > 0 && !answeredBy(all, R, t) && (!RT.many(R) || RT.shouldFixFor(R, t, byId, PW.rootOf)) ? { id: t.id, n: f.should_fix.n, review: R.id, ...(titles ? { titles: f.should_fix.titles } : {}) } : null; }).filter(Boolean);
}

// -> { key, text, n, should_fix_left, checks, summary } when the run is done, else null. `text` is the result in as many facts as the wake line holds (done-summary.cjs), `summary` all of them. `snap`: { runId, tasks, integrations, steps }; `exceptions`: derive() of the same rows.
// `extra` (optional): { spawned, cost_usd }, read by the watcher when the run is done (done-summary.cjs).
// `opts.pointer: false`: the record the line points to could not be written, so the line points nowhere.
function doneOf(snap, exceptions = [], extra = {}, opts = {}) {
  if (!snap || !Array.isArray(snap.tasks)) return null;
  const { runId } = snap;
  const all = snap.tasks;
  const byId = new Map(all.map((t) => [t.id, t]));
  const tasks = all.filter((t) => t.run_id === runId && t.state !== 'cancelled');
  const work = tasks.filter((t) => !isReview(t) && !t.repairs && !t.follows_up && PW.policyOf(t, byId));
  if (!work.length) return null;
  if (!tasks.every((t) => t.state === 'done' || (isReview(t) && settled(t, byId)))) return null;
  let integrates = false;
  for (const t of work) {
    const plan = PW.policyOf(t, byId);
    if (plan.review && !(t.review && (t.review.state === 'holds' || DS.handMergedFix(t, byId)))) return null; // a fix the orchestrator made and merged by hand, no review of its own, is named in the result, never counted held
    if (plan.review && require('./review-panel.cjs').shortOf(t, plan, byId, PW)) return null; // a plan that lists reviewers is done only with as many different reviewers holding it
    if (plan.integrate) { integrates = true; if (!(t.integration && t.integration.state === 'merged')) return null; }
  }
  const own = `belay/integrate/${runId}`;
  const newest = (snap.integrations || []).filter((i) => i.run_id === runId && i.into_branch === own).reduce((a, b) => (!a || Number(b.began_seq ?? b.seq) > Number(a.began_seq ?? a.seq) ? b : a), null);
  if (integrates && (!newest || !['merged', 'evaluated'].includes(newest.state) || newest.passed === false || require('../core/integration-checks.cjs').unfinishedOf(newest.checks).length)) return null; // a head with a check that did not finish is not done (E13 wakes); evaluated: merged, then its checks ran on the head
  // A halt on a finished task (done or cancelled) holds nothing back when it is an E1 for a step the finished work does not need (a missing re_review, fix or build:
  // the work was judged and merged by its own steps, checked above). The other halts name a failure, or an absent review or integrate (work the plan never did): they hold it.
  const finishedE1 = (e) => PW.finishedE1(e, byId.get(e.task_id));
  const skipped = exceptions.filter((e) => finishedE1(e) && PW.haltedIds([e], all).size);
  if (PW.haltedIds(exceptions.filter((e) => !finishedE1(e)), all).size) return null;
  const finished = { size: new Set(skipped.map((e) => e.task_id)).size }; // distinct tasks
  // due() lists a step whose claim already ended (an exception the orchestrator answered by making the fix itself): the executor never takes it again (build-gate.cjs
  // claimedMap), so nothing can change it and it holds nothing back. A claim still `started` is checked next.
  const BG = require('./build-gate.cjs'), claimed = BG.claimedMap(snap.steps || []);
  if (due({ runId, tasks: all, integrations: snap.integrations || [], steps: snap.steps || [], rounds: snap.rounds, failures: snap.failures }).filter((c) => !claimed.has(BG.keyOf(c.step, c.trigger))).length) return null;
  if ((snap.steps || []).some((s) => s.run_id === runId && s.outcome === 'started')) return null;
  const n = work.length;
  // Should-fix findings a held review left with no follow-up (the run's max_follow_ups was reached, or the plan has no follow_up): named, not waking.
  const RW = require('./review-wake.cjs'), RT = require('./review-trigger.cjs');
  const left = shouldFixOf(all, tasks, byId);
  const summary = DS.summaryOf({ runId, all, byId, tasks, shouldFix: left, integrates, extra });
  summary.halted_finished = finished.size;
  // What the result was built from, so `status` can say whether it is still the present one (done-log.cjs): how many tasks and integrations the run had. A later write to a row (a worktree removal, a sweep) changes neither.
  summary.basis = { tasks: new Set(all.filter((t) => t.run_id === runId).map((t) => t.id)).size, integrations: new Set((snap.integrations || []).filter((i) => i.run_id === runId).map((i) => i.id)).size };
  // A head that passed on a merge that ran no task check (`evaluate: false` and a check of its own) while a check that failed before never ran again: no "checks passed" for it.
  const LH = require('./lifted-halt.cjs'), lifted = integrates && newest.passed === true ? LH.unrerun(snap.integrations, runId) : [];
  const checks = integrates ? (lifted.length ? 'lifted' : newest.passed === true ? 'passed' : 'not_run') : 'none';
  // What the result is made of, not a row seq (a worktree removal or sweep appends rows and moves seqs): the newest integration and its head, and the run's task ids.
  const stateHash = require('node:crypto').createHash('sha1').update(tasks.map((t) => t.id).sort().join(',')).digest('hex').slice(0, 6);
  const key = `${integrates ? `${newest.id}@${String(newest.head_sha).slice(0, 8)}` : 'tasks'}#${stateHash}`;
  const text = DS.textOf(summary, { own, sha: integrates ? String(newest.head_sha).slice(0, 8) : null, checks: checks === 'passed' ? 'checks passed' : checks === 'lifted' ? LH.words(lifted) : 'checks not run', integrates, finished: finished.size, allIds: all.filter((t) => t.run_id === runId).map((t) => t.id), ref: require('../core/done-log.cjs').refOf(key), pointer: opts.pointer !== false });
  return { key, text, n, should_fix_left: left.map((x) => x.id), checks, summary };
}

// The wake event, as the exception wakes are: an `evaluated`-shaped event whose text wake.cjs passes through.
const wakeOf = (runId, d) => ({ event: 'policy_done', worker_id: `done:${runId}`, turn: 0, seq: null, key: d.key, text: d.text, summary: d.summary });

module.exports = { doneOf, wakeOf, shouldFixOf };
