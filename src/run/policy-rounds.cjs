'use strict';
// policy-rounds.cjs — ADR 0074 amendment 8. A failure belay can see in the rows is a round of work for the builder, not a wake: the plan's
// `fix` step reaches the failures the review loop did not. Pure: rows in, the one thing to do out; policy-exec.cjs `due()` and
// policy-wakes.cjs `derive` both ask here, so a failure the plan carries is not also an exception. A step here is named for its reason, and
// the digest and the receipts print the name:
//   fix_eval     a hand-back whose own evaluation failed goes back to its builder (a round)
//   fix_run      a hand-back whose evaluation could not run, twice, goes back to its builder (a round)
//   rerun_eval   the evaluation that could not run, or that the end of the worker cut off, is run again, once per hand-back (no round)
//   rerun_alone  a failure that ran beside other evaluations is run again with none beside it, once per hand-back (no round)
//   reask        a reviewer that released with no verdict is asked again, once per review (no round, a bound of its own)
//   fix_conflict an integrate conflict goes to the builder of the conflicting task as a fix task (not a fix round: its own bound, max_conflict_rounds; conflict-fix.cjs)
//   fix_checks   integration checks that failed go to the builder as a fix task (a round)
//   fix_commit   a done hand-back with no commit past its base (or work left uncommitted) goes to the builder as a fix task (a round); a done fix left uncommitted too (no round: commit-fix.cjs)
//   rerun_merge  a merge whose checks did not finish in the call's budget is checked again, only those, with a full budget (no round, once per integration)
//   note_flaky   a pass on a retry is recorded as a fact (no round, no wake)
// A round is counted on the work the chain began from, against the run's max_fix_rounds (and fix_hard_cap): the fix tasks (`repairs`) other than the plan's conflict fixes, and
// the round steps above; a plan's conflict fix spends max_conflict_rounds instead (conflict-fix.cjs). At the cap nothing is due and E2 wakes (policy-wakes.cjs).

const ROUND_STEPS = new Set(['fix_eval', 'fix_run']); // steps that spend a round without making a fix task
const MERGE_FIX_STEPS = new Set(['fix_conflict', 'fix_checks', 'fix_commit']); // steps that make a fix task (a `repairs` row spends the round, except a fix_conflict fix: conflict-fix.cjs)
const RERUN_STEPS = new Set(['rerun_alone', 'rerun_eval']);
const SENDING = new Set(['fix_eval', 'fix_run', 'reask', 'fix_conflict', 'fix_checks', 'fix_commit']); // the steps that send a worker work (the budget rule)
const STEP_NAMES = new Set([...ROUND_STEPS, ...MERGE_FIX_STEPS, ...RERUN_STEPS, 'rerun_merge', 'reask', 'note_flaky']);
const REASK_MAX = 1; // a reviewer is asked again once; past it the evaluation that could not judge wakes (E5)
const COUNTED = new Set(['done', 'started', 'superseded']);
// A claim still `started` this long after it was made is not in flight: the evaluation budget (540 s) and slack. Its adapter is gone, or the step is stuck; the wait and the
// idle-close hold on it end, and it is read as finished (the next life's sweep writes the claim itself).
const STARTED_MAX_MS = 600000;
const flying = (rf, s) => s.outcome === 'started' && rf.now - Number(s.at || 0) <= STARTED_MAX_MS;
const ANSWER_MAX_MS = 2700000; // how long a merge fix may be out before the integration it answers reads as unanswered again (45 min); a fix that never returns must not defer the cap wake for ever

const failing = (r) => ((r && r.checks) || []).filter((c) => c && c.passed === false);
const beside = (c) => (Array.isArray(c.concurrent) ? c.concurrent.length : 0);
const FW = require('./failure-words.cjs');
const checkName = FW.checkName;
const cleanRefutation = (r) => r.executable === true && failing(r).length > 0 && failing(r).every((c) => c.kind === 'verdict' && c.executable === true);
const isReviewTask = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const handBy = (t) => (t && t.handoff && typeof t.handoff.by === 'string' ? t.handoff.by : null);
const rootOf = (t, byId) => { for (let n = 0; t && t.repairs && byId.get(t.repairs) && n < 100; n++) t = byId.get(t.repairs); return t; };
const reopened = (s) => s.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(s.error || ''); // a skip the claim reopens took nothing
const clean = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);

// A run that states neither lever gets the documented max_fix_rounds default (2): the rounds are never unbounded.
const DEFAULT_MAX = 2;
const CF = require('../core/conflict-fix.cjs');
const COF = require('../core/commit-fix.cjs');
const CS = require('../core/check-start.cjs');
const capsOf = (run) => {
  const hard = require('../core/hard-cap.cjs').declared(run); // the default cap nobody set is not a limit of the plan
  return { max: run && run.max_fix_rounds != null ? Number(run.max_fix_rounds) : (hard == null ? DEFAULT_MAX : null), hard, conflict: CF.maxOf(run),
    ...(run && run.orch_since != null ? { since: Number(run.orch_since) } : {}) }; // when the present life of a run that was carried on began: carried here because every reader of the rounds passes the caps
};
const WAIT_MAX_MS = 120000; // how long a failure waits for the run's other evaluations before it is run (or sent back) anyway

// `snap`: { runId, tasks (task.list rows, every run), steps, failures (release_failed events), caps, integrations }.
function ctxOf(snap) {
  const { runId } = snap;
  return {
    runId, now: snap.now != null ? Number(snap.now) : Date.now(), byId: new Map((snap.tasks || []).map((t) => [t.id, t])),
    tasks: (snap.tasks || []).filter((t) => t.run_id === runId),
    steps: (snap.steps || []).filter((s) => s.run_id === runId),
    failures: snap.failures || [], caps: snap.caps || { max: null, hard: null },
    integrations: (snap.integrations || []).filter((i) => i.run_id === runId),
  };
}

const rootIdOf = (rf, id) => { const t = rf.byId.get(id); return t ? rootOf(t, rf.byId).id : id; };
// The round steps taken for the work a chain began from (started ones count: the round is spent when it is claimed).
const stepRounds = (rf, rootId, only) => rf.steps.filter((s) => (only ? s.step === only : ROUND_STEPS.has(s.step)) && COUNTED.has(s.outcome) && s.task_id && rootIdOf(rf, s.task_id) === rootId).length;
// The fix tasks of the chain, a merge-conflict fix apart from the rest (conflict-fix.cjs): it is not a fix round, and has the run's max_conflict_rounds of its own.
const chainTasks = (rf, rootId) => rf.tasks.filter((t) => t.repairs && !(t.follows_up && t.follows_up.root) && rootOf(t, rf.byId).id === rootId);
const isConflictFix = (rf, t) => t.conflict_fix === true; // derived by the core on the task view (conflict-fix.cjs)
const conflictTasks = (rf, rootId) => chainTasks(rf, rootId).filter((t) => isConflictFix(rf, t)).length;
const fixTasks = (rf, rootId) => chainTasks(rf, rootId).filter((t) => !isConflictFix(rf, t) && !COF.isFixAsk(t, rf.byId)).length;
const conflictLeft = (rf, rootId) => conflictTasks(rf, rootId) < (rf.caps.conflict != null ? rf.caps.conflict : CF.DEFAULT_MAX_CONFLICT_ROUNDS);
const used = (rf, rootId) => fixTasks(rf, rootId) + stepRounds(rf, rootId);
const left = (rf, rootId) => { const u = used(rf, rootId); const { max, hard } = rf.caps; return (max == null || u < max) && (hard == null || u < hard); };
// `cause` is the kind of the round that was wanted and `last` a short cut of why (the last error text), both for the E2 wake: the orchestrator reads why before it retries.
const capFact = (rf, rootId, cause, last) => ({ cap: true, used: used(rf, rootId), max: rf.caps.max != null ? rf.caps.max : rf.caps.hard, cause, last: clean(last, 80) });
// The conflict bound reached: the E2 wake says it is that bound, not the fix cap.
const conflictCap = (rf, rootId, cause, last) => ({ cap: true, conflict: true, used: conflictTasks(rf, rootId), max: rf.caps.conflict != null ? rf.caps.conflict : CF.DEFAULT_MAX_CONFLICT_ROUNDS, cause, last: clean(last, 80) });

// Whether another evaluation of the run is running or queued: a hand-back not yet evaluated (not a stand-down, which is never evaluated, and not known lost),
// or a re-run in flight. Bounded: `since` is when the failure was evaluated, and past WAIT_MAX_MS it no longer waits (an evaluation lost with its adapter
// would otherwise hold it for ever).
function othersEvaluating(x, rf, since) {
  if (rf.steps.some((s) => RERUN_STEPS.has(s.step) && flying(rf, s))) return true; // never two re-runs at once, whatever the bound (but not for a claim a dead adapter left)
  if (rf.now - Number(since || 0) > WAIT_MAX_MS) return false;
  const ev = (t) => t.results && Number(t.results.evaluated_at) >= Number(t.handoff.at);
  const lost = (t) => rf.failures.some((f) => f.task_id === t.id && Number(f.written_at) >= Number(t.handoff.at));
  return rf.tasks.some((t) => t.id !== x.id && t.state === 'released' && t.handoff && !t.handoff.stood_down && !ev(t) && !lost(t));
}

// -> what the plan does for a hand-back that did not pass, or null when the plan does not carry it (the exception stands):
//   { step, worker, prompt }   the step due now        { wait: true }   a step is in flight or the run's other evaluations finish first
//   { cap: true, used, max, cause }   a round is wanted and the cap is spent (E2)
// `x`: a task in `released` state; `P`: its plan.
function action(x, P, rf) {
  if (!x || x.state !== 'released' || !x.handoff) return null;
  const hand = Number(x.handoff.at);
  const r = x.results || {};
  const own = r.trigger === 'release' && !r.stale && Number(r.evaluated_at) >= hand; // belay's own evaluation of this hand-back; one judged under an acceptance since amended (`stale`) is no failure to fix
  const mine = (name) => rf.steps.filter((s) => s.task_id === x.id && s.step === name && !reopened(s));
  const since = (name) => mine(name).filter((s) => Number(s.at) >= hand);
  if (rf.steps.some((s) => s.task_id === x.id && (ROUND_STEPS.has(s.step) || RERUN_STEPS.has(s.step) || s.step === 'reask') && flying(rf, s))) return { wait: true };
  const root = rootOf(x, rf.byId);
  const round = (step, cause, prompt, last) => (left(rf, root.id)
    ? { step, worker: handBy(x), prompt: `${prompt} Fix round ${used(rf, root.id) + 1}${rf.caps.max != null ? ` of ${rf.caps.max}` : ''}.` }
    : capFact(rf, root.id, cause, last));
  if (own && !r.passed) {
    if (cleanRefutation(r)) return null; // the review's refutation: the fix step answers it
    if (isReviewTask(x)) {
      if ((P.fix !== 'builder' && !require('./made-review.cjs').isMade(x)) || r.executable !== false || mine('reask').length >= REASK_MAX) return null; // a review the orchestrator made with a review step of its own is asked again too (made-review.cjs)
      const said = ((r.checks || []).find((c) => c && c.kind === 'verdict' && c.detail) || { detail: {} }).detail.reason; // why it was not counted: a missing verdict, an invalid form, a hold with a blocking finding
      return { step: 'reask', worker: handBy(x), prompt: `belay: your hand-back of review ${x.id} carried no verdict belay can count${said ? `: ${clean(said, 600)}` : ''}. Judge the work and release the review with your verdict.` };
    }
    if (P.fix !== 'builder' || CS.firstNoStart(r.checks)) return null; // a check that cannot start is not the builder's to fix and never passes: the orchestrator is told at once (E5)
    if (failing(r).some((c) => beside(c) > 0) && !since('rerun_alone').length) return othersEvaluating(x, rf, r.evaluated_at) ? { wait: true } : { step: 'rerun_alone', worker: handBy(x) };
    const held = failing(r).map(require('../core/failing-check.cjs').heldShort).find(Boolean); // only the user can pass it, so the worker must not work around it
    return round('fix_eval', 'tests red', `${FW.sentBack(x.id, failing(r), 420)}${held ? ` Note: ${held}. If the check cannot pass without it, say so in your hand-back and do not work around it.` : ''}`, FW.lastWord(failing(r)));
  }
  // belay could not commit the hand-back (Codex cannot): never re-evaluate it, which would judge uncommitted work. A failing commit hook is the worker's to fix
  // (a round with the hook's output); every other cause (a secret, HEAD, a lock, the time bound, identity, signing) is the orchestrator's: null, which raises E5.
  const ce = x.handoff.commit;
  if (!own && !isReviewTask(x) && ce && ce.made === false && ce.error && Number(ce.at) >= hand) {
    if (P.fix !== 'builder' || ce.reason !== 'hook') return null;
    return round('fix_run', 'commit refused by a hook', `belay: your hand-back of task ${x.id} was not committed: a git hook refused it (${clean(String(ce.error).replace(/^git commit failed: /, ''), 300)}). Fix what the hook reports in your worktree, and release the task again.`, 'commit hook');
  }
  // The end of its worker cut the evaluation off (readFailures `cut`): belay makes it up, once, for a review's verdict and for a plan with no fix step too.
  if (!own && !since('rerun_eval').length && rf.failures.some((e) => e.cut && e.task_id === x.id && Number(e.written_at) >= hand)) return othersEvaluating(x, rf, hand) ? { wait: true } : { step: 'rerun_eval', worker: handBy(x) };
  if (!own && !isReviewTask(x) && P.fix === 'builder' && !(r.stale && r.trigger === 'release' && Number(r.evaluated_at) >= hand)) { // results judged under an amended acceptance are no cause for a re-run or a fix_run
    const f = rf.failures.filter((e) => e.task_id === x.id && e.code !== 'E_CANCELLED' && Number(e.written_at) >= hand).sort((a, b) => Number(a.seq) - Number(b.seq)).pop();
    if (!f) return null;
    if (!since('rerun_eval').length) return othersEvaluating(x, rf, f.written_at) ? { wait: true } : { step: 'rerun_eval', worker: handBy(x) };
    return round('fix_run', 'eval could not run', `belay: belay could not evaluate your hand-back of task ${x.id} (${clean(f.code, 40)}), here or on a second try. Make sure your work is committed, and release the task again.`, f.code);
  }
  return null;
}

// A pass on a retry (the core marks it `flaky`): a fact for the digest, once per evaluation. -> true when its note is due.
const flakyDue = (x, rf) => !!(x.state === 'done' && x.results && x.results.trigger === 'release' && x.results.flaky && x.handoff && Number(x.results.evaluated_at) >= Number(x.handoff.at)
  && !rf.steps.some((s) => s.step === 'note_flaky' && s.task_id === x.id && !reopened(s) && Number(s.at) >= Number(x.results.evaluated_at)));

// Whether an integration row changed the run's branch (or is still working on it): a merge that ended `failed` or in a `conflict`, or abandoned, was aborted and the head is where it was; one whose
// head equals its base added nothing. Such a row says nothing about whether the head is red.
// When an integration began (integration.list's `began_seq`), not its row `seq`: removing a merge's tree appends a row for that older merge, which must not make it the newest again (done-wake.cjs).
const began = (i) => Number(i.began_seq ?? i.seq);
// A re-check (rerun_merge) merges no commit, so its head equals its base; it still says whether the head is red, because it ran checks of its own on it.
const ranChecks = (i) => i.state === 'evaluated' && (Array.isArray(i.checks) ? i.checks : []).some((c) => c && !c.reused_from && (c.not_finished === true || c.exit_code != null || c.executable === false));
// Only a rerun_merge row counts when it moved nothing: a checks-only call by anyone else (evaluate: false, a passing extra check) never re-ran the failing work's checks, so it lifts nothing.
// The row names the claim it was written under (its `trigger`: an integration, for a re-check), so it counts before the step records its row_ref.
const isRerunRow = (i, rf) => (i.acted_by === 'policy' && !!i.trigger && i.trigger.table === 'integration') || (rf.steps || []).some((s) => s.step === 'rerun_merge' && s.row_ref === `integration:${i.id}`);
const moved = (i, rf) => !['failed', 'conflict', 'abandoned'].includes(i.state) && (!(i.head_sha && i.base_sha && i.head_sha === i.base_sha) || (ranChecks(i) && isRerunRow(i, rf)) || clearsRed(i, rf));
// A merge by anyone that moved nothing and passed also counts when every check that had failed on this very head was cut by a time limit and passed in it with a longer one. It is
// the orchestrator's way out when a check only needed more time (integrate with that check in `checks`): no fix would ever land for such a red. Any other failure keeps its
// fix round however often the check is repeated until it passes.
const hadMoreTime = (c, k) => c.timed_out === true && Number(k.timeout_ms) > Number(c.timeout_ms) && !k.reused_from && require('./lifted-halt.cjs').ranAgain(c, k);
const clearsRed = (i, rf) => {
  if (i.state !== 'evaluated' || i.passed !== true || !i.head_sha || !Array.isArray(i.checks)) return false;
  const red = rf.integrations.filter((r) => r.id !== i.id && began(r) < began(i) && (r.into_branch || null) === (i.into_branch || null) && r.state === 'evaluated' && r.head_sha === i.head_sha && failing(r).length);
  return red.length > 0 && red.every((r) => failing(r).every((c) => i.checks.some((k) => k && hadMoreTime(c, k))));
};
// The newest integration into the run's own branch that moved the head: the one whose checks say whether it is red. A later GREEN evaluated merge clears the red; a later row that did not move the head does not.
function headRow(rf) {
  const own = `belay/integrate/${rf.runId}`;
  return rf.integrations.filter((i) => (!i.into_branch || i.into_branch === own) && moved(i, rf)).reduce((a, b) => (!a || began(b) > began(a) ? b : a), null);
}
// The work the newest evaluated-and-failed integration into the run's own branch blames, WHOEVER started that merge (the plan or the orchestrator by hand): its root work id, else null.
// The red hold and the plan's merge fix read only the plan's merges (redOf); the repair exemption reads this, so a red merge made by hand is repaired the same way.
function blamedOf(rf) {
  const newest = headRow(rf);
  if (!newest || newest.state !== 'evaluated' || newest.passed !== false) return null;
  const ids = Array.isArray(newest.task_ids) ? newest.task_ids : [];
  // No listed task's own check failed: the failing check is of a task that is on the head without being listed (it landed inside another's merge, or was left out
  // of the carry). That task reads failed on this head, so it is the one a repair names, and the one blamed here.
  const bad = (Array.isArray(newest.checks) ? newest.checks : []).filter((k) => k && k.passed === false && Array.isArray(k.task_ids) && k.task_ids.length);
  const other = bad.some((k) => ids.includes(k.task_ids[0])) ? null : (bad.map((k) => k.task_ids[0]).find((id) => rf.byId.get(id)) || null);
  const tid = other || failedTask(newest, ids);
  return tid ? rootIdOf(rf, tid) : null;
}
const failedTask = (i, ids) => {
  const c = (Array.isArray(i.checks) ? i.checks : []).find((k) => k && k.passed === false && Array.isArray(k.task_ids) && k.task_ids.length && ids.includes(k.task_ids[0]));
  return c ? c.task_ids[0] : ids[ids.length - 1];
};
// The plan that fixes a merge's failure on task `w`: the plan `w` acts under when it has a fix step (`fix: builder`), else null (no plan, no fix step, or `w` not done).
// The one definition mergeAction and the plan's integrate step share: a red head the plan does not carry must be an exception, never a step that ends done.
const fixingPlan = (w, planFor) => { const P = w && w.state === 'done' ? planFor(w) : null; return P && P.plan.fix === 'builder' ? P : null; };
// What the integrate step of `work` ends with when an earlier life of the run merged it and could not say so (policy-exec.cjs sweep) and its head is red: null when the plan's fix
// step takes that red, or the work landed before the one that failed; else the error of the live step (policy-steps-run.cjs integrate, policy-merge-batch.cjs), whose wake tells the orchestrator.
function redLeft(row, work, byId, planFor) {
  if (!row || row.state !== 'evaluated' || row.passed !== false || !work) return null;
  const ids = Array.isArray(row.task_ids) ? row.task_ids : [work.id], blamed = failedTask(row, ids), root = byId.get(blamed) && rootOf(byId.get(blamed), byId);
  if ((!root || root.id !== work.id) && ids.indexOf(work.id) < ids.indexOf(blamed)) return null;
  const P = planFor(work);
  const fixable = !!P && P.plan.fix === 'builder';
  return fixable && fixingPlan(byId.get(blamed), planFor) ? null : redError(row, blamed, fixable);
}
// The error of an integrate step on a red head that nothing carries: with the task whose check failed when the step's own plan has a fix step (`fixable`), and marked when belay's
// default time limit is all that failed. The wake words come from it (policy-wakes.cjs E8).
function redError(row, blamed, fixable) {
  const time = FW.moreTime(row.checks); // `run`: a merge check of the run is among them, which is given more time elsewhere than a task's
  return fixable || time ? `E_RED_HEAD: ${row.id} ${String(row.head_sha || '').slice(0, 7)} ${blamed}${time ? ` default_timeout${time === 'run' ? ' run' : ''}` : ''}` : `integration ${row.id} checks failed`;
}
// An integration the plan made that stopped on a conflict, or whose checks failed, and no newer integration names its tasks.
// -> { kind, integration, task (the one to fix), root, rev, step, worker, ... } | the same with { cap: true, used, max } | with { no_start } (a merge check that cannot start: no builder
// can fix it, so no step is due, the branch stays held and E5 tells the orchestrator, until a later merge into the run's branch passes with the task on it) | null.
// `planFor(task)`: { plan, rev } or null (policy-exec.cjs planOf).
function mergeAction(i, rf, planFor) {
  if (i.acted_by !== 'policy') return null;
  const conflict = i.state === 'conflict';
  if (!conflict && !(i.state === 'evaluated' && i.passed === false)) return null;
  const ids = Array.isArray(i.task_ids) ? i.task_ids : [];
  // Superseded means a later merge of THAT task (task_ids are cumulative: a later row names the earlier tasks it carries). A later red merge that names it does not lift a failure.
  const tid = conflict ? ((i.conflict && i.conflict.task_id) || ids[0]) : failedTask(i, ids);
  if (rf.integrations.some((o) => o.id !== i.id && began(o) > began(i) && (Array.isArray(o.task_ids) ? o.task_ids : []).includes(tid) && (conflict || (moved(o, rf) && o.passed !== false && !require('../core/integration-checks.cjs').unfinishedOf(o.checks).length)))) return null; // a later merge that did not finish its checks lifts nothing
  const ns = conflict ? null : CS.firstNoStart(i.checks); // answered by a merge that only runs the replaced checks on the same head too, which `moved` does not count
  if (ns && rf.integrations.some((o) => began(o) > began(i) && o.into_branch === i.into_branch && o.passed === true && (Array.isArray(o.task_ids) ? o.task_ids : []).includes(tid))) return null;
  const w = rf.byId.get(tid);
  const P = fixingPlan(w, planFor);
  if (!P) return null;
  const root = rootOf(w, rf.byId);
  const batch = [...new Set((Array.isArray(i.merged) ? i.merged : []).filter((m) => m && m.by_this_call === true).map((m) => rootIdOf(rf, m.task_id)))]; // the works this call landed together
  const base = { kind: conflict ? 'conflict' : 'checks', integration: i, task: w, root, rev: P.rev, batch, cause: conflict ? 'integrate conflict' : 'integration checks failed' };
  // The orchestrator replaced the check, and the new one started and failed: that merge is the orchestrator's own, which the plan does not carry, so the halt's words say how to repair it.
  if (ns) return { ...base, no_start: ns.name, ...(rf.integrations.some((o) => began(o) > began(i) && o.into_branch === i.into_branch && o.state === 'evaluated' && o.passed === false && !CS.firstNoStart(o.checks) && (Array.isArray(o.task_ids) ? o.task_ids : []).includes(tid)) ? { failed_since: true } : {}) };
  // Already answered: a merge fix (fix_conflict, fix_checks) was claimed for THIS integration and its fix is out or done (and the retry follows it). Its round is the one
  // that spent the cap, so the same conflict must not read as one the cap stops; the cap is for a NEW conflict or failure after the fix. Not answered once the fix is
  // cancelled, or has been out longer than ANSWER_MAX_MS without finishing.
  const claim = rf.steps.find((s) => MERGE_FIX_STEPS.has(s.step) && s.trigger_id === i.id && !reopened(s) && COUNTED.has(s.outcome));
  if (claim) {
    // The fix the claim made: the task its row_ref names, or the task holding the lease it names (a step the orchestrator got to first ends superseded with the lease),
    // else the fix task stamped with this integration as its trigger.
    const ref = claim.row_ref || '';
    const fix = (/^task:/.test(ref) ? rf.byId.get(ref.slice(5)) : /^lease:/.test(ref) ? rf.tasks.find((t) => t.lease && t.lease.id === ref.slice(6)) : null)
      || rf.tasks.find((t) => t.repairs && t.acted_by === 'policy' && t.trigger && t.trigger.id === i.id && rootOf(t, rf.byId).id === root.id) || null;
    const recent = rf.now - Math.max(Number(claim.at || 0), Number(rf.caps.since || 0)) <= ANSWER_MAX_MS; // nobody works while a run is ended: that time does not count
    const out = claim.outcome === 'started' ? recent : !!fix && fix.state !== 'cancelled' && (fix.state === 'done' || recent);
    if (out) return { ...base, answered: true };
  }
  const wf = require('./step-wait.cjs').waitingFix(rf, conflict ? 'fix_conflict' : 'fix_checks', i.id, root.id); // a fix this step wrote and waits to hand over is its round already: neither a second one nor the cap
  if (wf) return { ...base, step: conflict ? 'fix_conflict' : 'fix_checks', worker: handBy(w) };
  const cap = conflict ? conflictCap : capFact;
  if (conflict ? !conflictLeft(rf, root.id) : !left(rf, root.id)) return { ...base, ...cap(rf, root.id, base.cause, conflict ? ((i.conflict && i.conflict.files) || []).slice(0, 3).join(', ') : (Array.isArray(i.checks) ? i.checks.filter((c) => c && c.passed === false).map((c) => require('./digest-result.cjs').cmdOf(c)).join('; ') : '')) }; // the digest's naming: a node --test check names its test files
  return { ...base, step: conflict ? 'fix_conflict' : 'fix_checks', worker: handBy(w) };
}

// The claim that took this fix step for the integration, whatever version of its row the claim names; one put back (E_PAUSED, E_NOT_NOW) took nothing.
const mergeFixClaim = (rf, step, id) => rf.steps.find((s) => s.step === step && s.trigger_table === 'integration' && s.trigger_id === id && !reopened(s)) || null;

// An integration the plan made whose checks did not finish in the call's budget, none really failed, and that is the newest to move the run's branch: its unfinished
// checks are run again alone in a call of their own (rerun_merge), once for each integration (a row that a rerun_merge wrote is not run again: E13 wakes).
// -> { root, rev, task_ids } | { wait: true } while it is claimed and in flight | null.
function rerunMergeAction(i, rf, planFor) {
  if (i.acted_by !== 'policy' || i.state !== 'evaluated' || i.passed !== null) return null;
  if (!require('../core/integration-checks.cjs').unfinishedOf(i.checks).length) return null;
  if (headRow(rf) !== i && headRow(rf) && headRow(rf).id !== i.id) return null;
  const ids = Array.isArray(i.task_ids) ? i.task_ids : [], tid = ids[ids.length - 1], w = rf.byId.get(tid), P = w && w.state === 'done' ? planFor(w) : null;
  if (!P) return null;
  const claims = rf.steps.filter((s) => s.step === 'rerun_merge' && !reopened(s) && (s.trigger_id === i.id || s.row_ref === `integration:${i.id}`));
  if (claims.length) return claims.some((s) => s.outcome === 'started') ? { wait: true } : null; // in flight: it may be waiting for an evaluation slot, and no row is written until it runs
  return { root: rootOf(w, rf.byId), rev: P.rev, task_ids: ids };
}

// The branch is red when the newest integration into the run's own branch ran its checks and they failed. Nothing else is merged onto it only while the PLAN carries
// the red: a policy integration the plan sends back to its builder (a fix_checks step is due or its fix is open) or that is at the cap (E2 is raised). A merge the
// orchestrator made, a plan with no fix step, and a fix that was cancelled hold nothing: the E8 wakes as it always did and the other merges go on.
// -> { integration, root } (`root`: the work whose retry is to be merged) | null. `planFor(task)`: { plan, rev } or null.
function redOf(rf, planFor) {
  const newest = headRow(rf);
  if (!newest || newest.state !== 'evaluated' || newest.passed !== false) return null;
  const m = planFor ? mergeAction(newest, rf, planFor) : null;
  if (!m) return null;
  const claim = rf.steps.find((s) => MERGE_FIX_STEPS.has(s.step) && s.trigger_id === newest.id && !reopened(s));
  const fix = claim && /^task:/.test(claim.row_ref || '') ? rf.byId.get(claim.row_ref.slice(5)) : null;
  if (claim && (claim.outcome === 'done' || claim.outcome === 'superseded') && (!fix || fix.state === 'cancelled')) return null;
  return { integration: newest, root: m.root.id };
}

// The ids of the released hand-backs a failure is waiting on the run's other evaluations for (the idle close holds for them: the wait is bounded).
function waitingIds(rf, policyFor) {
  return rf.tasks.filter((x) => x.state === 'released' && x.handoff).filter((x) => { const P = policyFor(x); const a = P ? action(x, P, rf) : null; return !!(a && a.wait); }).map((x) => x.id);
}

// The newest fix task a merge-side step (fix_conflict, fix_checks) made for the work, once it is done: the work is merged again after it. null while it is
// still being worked, or when no such step finished.
function mergeFixOf(rf, rootId) {
  const s = rf.steps.filter((k) => MERGE_FIX_STEPS.has(k.step) && (k.outcome === 'done' || k.outcome === 'superseded') && /^task:/.test(k.row_ref || '') && k.task_id && rootIdOf(rf, k.task_id) === rootId).pop();
  const f = s ? rf.byId.get(s.row_ref.slice(5)) : null;
  return f && f.state === 'done' ? f : null;
}
// A done work whose judged head is its base (it committed nothing), or whose judged content is not all committed: integrate merges only a commit. Of a fix only the second is
// read: its branch has the work's commits, and a fix may rightly change nothing. The ask itself (a commit fix) is never asked again.
function noCommit(x) {
  const r = x && x.results; const base = x && !x.repairs && x.worktree && x.worktree.base_sha;
  if (!x || x.state !== 'done' || COF.isCommitFix(x) || isReviewTask(x) || !r || r.trigger !== 'release' || !x.handoff || !(Number(r.evaluated_at) >= Number(x.handoff.at))) return null;
  if (base && r.head_sha === base) return `nothing new on your branch since ${String(base).slice(0, 8)}`;
  if (r.uncommitted === true) return `uncommitted changes (${(r.uncommitted_paths || []).slice(0, 3).join(', ')})`;
  return null;
}
// The step is claimed on the task it asks about (its trigger); for a fix its `task_id` is the root work, as for every other fix task.
const asksOf = (rf, x) => rf.steps.filter((s) => s.step === 'fix_commit' && (s.trigger_id || s.task_id) === x.id && !reopened(s));
// The ask made for `x`: the task an ended step names, else by its own origin (a step that ended in an exception, or was put back before it handed the ask over, has written it too).
const commitFixOf = (rf, x) => { const s = asksOf(rf, x).filter((k) => (k.outcome === 'done' || k.outcome === 'superseded') && /^task:/.test(k.row_ref || '')).pop(); return (s && rf.byId.get(s.row_ref.slice(5))) || COF.askFor(rf.tasks, x.id); };
// Whether the run has moved past a done fix, so it is not asked to commit any more: it is merged, a review judges it, or a later fix of the work stands (a run upgraded in the middle has such fixes).
function movedPast(x, rf) {
  if (x.integration && x.integration.state === 'merged') return true;
  const root = rootIdOf(rf, x.id);
  return rf.tasks.some((t) => t.id !== x.id && t.state !== 'cancelled' && (isReviewTask(t) ? (t.depends_on || []).includes(x.id)
    : !!t.repairs && !COF.isCommitFix(t) && Number(t.created_seq) > Number(x.created_seq) && rootIdOf(rf, t.id) === root));
}
// Review and merge of such a work wait until its commit fix is done. A fix (`P`: its plan) waits only while the ask is owed or out: no plan to ask, or an ask that was cancelled or failed, holds nothing.
function commitHeld(x, rf, P = null) {
  if (!noCommit(x)) return false;
  const f = commitFixOf(rf, x);
  if (!x.repairs) return !(f && f.state === 'done');
  if (movedPast(x, rf)) return false;
  if (f) return f.state !== 'done' && f.state !== 'cancelled';
  const taken = asksOf(rf, x);
  return taken.length ? taken.some((s) => s.outcome === 'started') : !!P && P.fix === 'builder';
}
// The done fix of work `x` that waits for its commit, or null. `planOf(task)`: the task's plan or null.
const heldFixOf = (x, rf, planOf) => rf.tasks.find((t) => t.repairs && t.state === 'done' && rootIdOf(rf, t.id) === x.id && commitHeld(t, rf, planOf(t))) || null;
// What the ask says of files a check or test left or changed. The commit comes first, so that git restore cannot lose the builder's own edits, and a tracked file is never deleted.
// A Codex worker is told something else (policy-rounds-run.cjs CODEX_WORDS): belay commits its whole tree.
const LEFTOVERS = 'Commit everything that is yours first. Then look at what git status still lists. A tracked file that only a check or test changed: put it back with git restore <file>, never delete it. A new file: delete it only if your own run of a check just created it. If you are not sure about a file, leave it as it is and name it in your hand-back.';
// -> { step: 'fix_commit', worker, spec } | { cap: true, ... } | null; taken once per work (the fix task is the round, a `repairs` row) and once per fix (no round).
function commitAction(x, P, rf) {
  const why = noCommit(x);
  if (!why || P.fix !== 'builder' || asksOf(rf, x).length || (x.repairs && movedPast(x, rf))) return null;
  if (!x.repairs && !left(rf, x.id) && !COF.askFor(rf.tasks, x.id)) return capFact(rf, x.id, 'no commit since base', why); // an ask already written is its round: the retake hands it over (step-wait.cjs carry)
  return { step: 'fix_commit', worker: handBy(x), spec: `Task ${x.id} was handed back done, but ${why}: commit your work in your worktree (git add, git commit), run your checks, and release the task again. ${LEFTOVERS}` };
}
const isMergeFix = (rf, t) => rf.steps.some((s) => MERGE_FIX_STEPS.has(s.step) && s.row_ref === `task:${t.id}`) || COF.isCommitFix(t) || require('./step-wait.cjs').isMergeSideFix(t); // a merge fix still waiting to be handed over, or landed unnamed, is one too: by the task's own origin

// The text of a merge-side fix task (the spec): belay's facts only.
function mergeSpec(m, runId) {
  const i = m.integration; const branch = `belay/integrate/${runId}`;
  if (m.kind === 'conflict') {
    const files = i.conflict && Array.isArray(i.conflict.files) ? i.conflict.files.slice(0, 10).join(', ') : '';
    return `Integrate conflict: task ${m.task.id} conflicts with ${branch}${files ? ` in ${files}` : ''}. In your worktree, merge or rebase ${branch} into your branch and resolve the conflicts, run your checks, commit, and release.`;
  }
  const failed = (Array.isArray(i.checks) ? i.checks : []).filter((c) => c && c.passed === false);
  const bad = failed.map((c) => `${Array.isArray(c.argv) ? require('../core/check-dedup.cjs').label(c.argv, 120) : '?'} ${FW.endOf(c)}`.trim()); // a worker must be able to RUN the command: the whole line, cut in the middle past its limit (the short form is for wakes and the digest)
  const b = Array.isArray(m.batch) ? m.batch : [];
  const together = b.length > 1 ? ` This merge landed ${b.length} works together (${b.slice(0, 20).join(', ')}${b.length > 20 ? `, and ${b.length - 20} more` : ''}): the failure may come from any of them, so look at what each changed.` : '';
  return `Integration checks failed on the merged head (${branch}, with task ${m.task.id} and the other merged work in it), not necessarily in your own tree: ${clean(bad.join('; ') || 'no check ran', 500)}.${together} In your worktree, first merge ${branch} into your branch (that reproduces the failure), make those checks pass, commit, and release.${FW.mergeLimit(failed)}`;
}

// The run's release_failed events (an evaluation that ended with no result), each with the task it was for; [] when there is no ledger read or it fails.
// With `tasks`, the hand-backs whose evaluation the end of their worker cut off are added (`cutOff`), so every reader sees them as evaluations that ended with no result.
async function readFailures(core, runId, tasks = null, inHand = null) {
  if (!core || !core.memory || typeof core.memory.events !== 'function') return [];
  let out;
  try { out = (((await core.memory.events({ run_id: runId, kinds: ['release_failed'] })) || {}).events || []).map((e) => ({ ...e, task_id: e.task_id || (Array.isArray(e.row_ids) ? e.row_ids[0] : null) })); } catch { return []; }
  const recordOf = (t) => out.filter((f) => f.task_id === t.id && Number(f.written_at) >= Number(t.handoff.at));
  const unread = (tasks || []).filter((t) => t.run_id === runId && unreadHand(t) && recordOf(t).every((f) => BY_THE_END.has(f.code)));
  if (!unread.length || !core.worker || !core.worker.list) return out;
  let cut;
  try { cut = cutOff(unread, ((await core.worker.list({})) || {}).workers || [], inHand, (t) => recordOf(t).length > 0); } catch { return out; } // unknown: asked again on the next read
  const ids = new Set(cut.map((f) => f.task_id));
  return out.filter((f) => !ids.has(f.task_id)).concat(cut); // one entry for such a hand-back: the end's own record gives way
}

// A hand-back that no evaluation has read.
const unreadHand = (t) => t.state === 'released' && !!t.handoff && !t.handoff.stood_down && !(t.results && Number(t.results.evaluated_at) >= Number(t.handoff.at));
// The failure records that stopping a worker leaves on its hand-back: the evaluation cancelled, not begun, or lost with the store's owner. When it was the end of the run that
// stopped the worker (`run_close`), they say no more than that the run ended, and the evaluation is made up too. After any other stop, and for a dead worker, a record is final.
const BY_THE_END = new Set(['E_CANCELLED', 'E_NOT_STARTED', 'E_OWNER_LOST']);
// The run manager evaluates a hand-back when its worker's turn ends. When the run ended or crashed before that, no turn end comes and nothing would. (A worker that
// dies within the run is looked after by the run manager itself, late-handback.cjs.) `unread`: such hand-backs; `inHand(workerId)`: whether this process still evaluates for that worker. -> one entry
// each, in the shape of a release_failed event, `cut: true`. A worker that may still run (any other state, a paused one, or no row) is waited for, and one that
// the user or the orchestrator stopped is theirs: belay starts nothing on its work.
const closed = (w) => w.state === 'stopped' && w.stopped_by === 'run_close';
function cutOff(unread, workers, inHand, recorded) {
  const byId = new Map(workers.map((w) => [w.id, w]));
  return unread.filter((t) => { const w = byId.get(t.handoff.by); return !!w && (closed(w) || (w.state === 'dead' && !recorded(t))) && !(inHand && inHand(w.id)); })
    .map((t) => ({ id: `cut:${t.id}:${t.handoff.at}`, cut: true, kind: 'release_failed', code: t.handoff.commit && t.handoff.commit.error ? 'E_COMMIT' : 'E_NOT_STARTED', task_id: t.id, worker_id: t.handoff.by, run_id: t.run_id, written_at: Number(t.handoff.at), seq: Number(t.seq) || 0, message: JSON.stringify({ by: 'the worker ended before its hand-back was evaluated', seq: Number(t.seq) || 0 }) }));
}

module.exports = { rootIdOf, rerunMergeAction, headRow, blamedOf, failedTask, fixingPlan, redLeft, redError, conflictTasks, waitingIds, redOf, RERUN_STEPS, commitAction, commitHeld, heldFixOf, noCommit, LEFTOVERS, readFailures, ctxOf, capsOf, action, flakyDue, mergeAction, mergeFixClaim, mergeFixOf, isMergeFix, mergeSpec, stepRounds, used, left, failing, checkName, ROUND_STEPS, MERGE_FIX_STEPS, SENDING, STEP_NAMES, REASK_MAX };
