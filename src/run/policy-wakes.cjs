'use strict';
// policy-wakes.cjs — ADR 0073 decisions 1 to 4. Under a plan (a task's `policy`) the run wakes the orchestrator on exceptions and on
// nothing routine. The exceptions are derived from store rows, level-triggered, never taken from a worker's words:
//   E1 the plan has no field for the step a fact calls for   E2 the fix cap          E3 a conflict at a policy integrate
//   E4 a worker death, stale or restart_failed (today's wakes, unchanged)            E5 an evaluation that failed or could not judge (under a plan with `fix`, a round for the builder: policy-rounds.cjs; E2 at the cap)
//   E6 a failing check that ran beside other evaluations (re-run alone first; a pass on a retry is a note)       E7 a hold with should-fix findings
//   E8 a policy step that failed (a policy_step row finished `exception`)            E9 budget (today's budget_pause)
//   E10 paused, pre_close, note_refuted, scrub_alarm (today's wakes, unchanged)
// E4, E9 and E10 already are wakes; `exceptionOf` only names them for the run receipt. E1 to E3 and E5 to E8 are derived here: one wake
// per (exception, trigger row), kept in the watcher's `sent` set, and the same text on both wake paths (headless and interactive).
// The wake is an `evaluated` event (wake.cjs passes its text through): kind, task, trigger row and plan field (or `none`) come first,
// then the facts and a closing `Halted.` (no policy step on the task until the orchestrator acts or amends), the whole cut to the wake cap; E2 and E7 carry the finding titles review-wake.cjs already builds (ADR 0063).
// A wake derived here is data, never an instruction, and no exception is resolved by belay (decision 4): this module only reads.
// Halt (decision 3): an active E1 to E8 halts the task and its fixes; `haltedIds` says which, for the executor
// (haltScope: what one halt covers). E1, E2, E3, E5, E6 and E7 are active while the condition they name holds in the rows, so an
// orchestrator's act that clears it (a new task row, an amend included) lifts the halt; E8 lifts only on an amend, a cancel, a re-assign or a
// fix or review the orchestrator made of the task, after the step. A wake is keyed on the FACT (the evaluation, the review, the step), never on the trigger row's current seq, so an amend
// that rewrites the row does not send it again. The canonical table of trigger, task, key and lift is in api.md (Policy exception wakes).

const reviewWake = require('./review-wake.cjs');
const RF = require('./policy-rounds.cjs');
const RT = require('./review-trigger.cjs');
const CS = require('../core/check-start.cjs'); // a check whose command cannot start
const MR = require('./made-review.cjs'); // a review the orchestrator made with a review step of its own

// Whether the text names the id as a whole token: feat-1 is not named by a text that has feat-10.
const names = (text, id) => id != null && new RegExp(`(^|[^A-Za-z0-9._-])${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9._:-]|:)`).test(text);
const { CAP } = require('./wake-fit.cjs');
const WAKE_TEXT_MAX = 221; // release-eval.cjs WAKE_TEXT_MAX; the mod's text budget less the plugin name
const ESC_KINDS = new Set(['question', 'blocked', 'scope', 'conflict', 'spec']);
// A hand-back's escalation (ADR 0074 amendment 4): the facts, and whether the orchestrator has acted on the task since (re-assigned, cancelled,
// amended or evaluated it after the hand-back). null when the hand-back asks for nothing.
function escalationFact(x) {
  const esc = x && x.handoff && x.handoff.result && x.handoff.result.escalate;
  if (!esc || typeof esc !== 'object' || typeof esc.reason !== 'string' || !esc.reason.trim()) return null;
  const at = Number(x.handoff.at) || 0;
  const acted = require('./escalation-answer.cjs').answered(x); // re-assign, cancel, amend or an orchestrator evaluation to done
  return { detail: { task: x.id, by: x.handoff.by || null, kind: ESC_KINDS.has(esc.kind) ? esc.kind : 'other', reason: esc.reason }, fact: { key: `${x.id}@${at}`, seq: at, at }, acted };
}
// The escalation of a task under no plan: it wakes and halts nothing. The same shape and key as derive's, so the wait and the wake claim it once.
function unplannedEscalation(x, byId) {
  const es = escalationFact(x);
  if (!es) return null;
  if (byId && isVerdictTask(x) && Array.isArray(x.depends_on) && x.depends_on.length > 1 && x.depends_on.some((d) => byId.get(d) && policyOf(byId.get(d), byId))) return null; // derive files it under each planned work it judged (one wake per work)
  return { exception: 'escalation', task_id: x.id, trigger: { table: 'task', id: x.id, seq: Number(x.seq) || 0 }, field: 'none', seq: es.fact.seq, key: es.fact.key, uid: `escalation:none:${es.fact.key}`, detail: { ...es.detail, planned: false } };
}
const REVISION_IDS = 200; // task ids per policy.revisions call (its cap is 500)
const AMEND_LIFTS = new Set(['E1', 'E2', 'E5', 'E6', 'E7', 'escalation']); // a plan amend after the exception lifts these halts (E8's own lift reads its step's policy_rev)
const MERGE_SIDE = new Set(['integrate', 'fix_conflict', 'fix_checks', 'fix_commit']); // the steps whose E8 a passing merge lifts
const HALTING = new Set(['E1', 'E2', 'E3', 'E5', 'E6', 'E7', 'E8', 'escalation']); // E4 is the worker's, E9 pauses the run, E10 is not a task's

const bytes = (s) => Buffer.byteLength(s, 'utf8');
const parse = (v) => { if (v && typeof v === 'object') return v; try { const p = typeof v === 'string' ? JSON.parse(v) : null; return p && typeof p === 'object' ? p : null; } catch { return null; } };

const isReviewRow = (t) => ((t.results && t.results.checks) || []).some((c) => c && c.kind === 'verdict');
// Whether `t` takes the plan of `up`, the one task it depends on or repairs: a row a policy step wrote, or the review of planned work. Any other
// dependent (a plain task that waits on planned work) and a fix the orchestrator made that answers no deciding refutation of the work (it resolves its own plan) do not.
// A fix made with task.fixFromReview for planned work in the same run takes that work's plan, whether or not the plan's fix limit was reached (past it it is the
// orchestrator's choice of one more round; within it, say after an E1 on a plan with no fix step, it is the orchestrator's fix). Its hand-back then wakes nothing and the plan
// carries it on (assigns it when the plan has a fix step, re-reviews it, merges it on a hold). Decided from the fix's own `answers`, which the core writes at creation and no caller
// can name: one of them is a review task of the work it repairs or of one of that work's fixes. It does not read the work's verdict now, so the fix and its re-review keep the plan after the verdict. A task made with
// task.create and `repairs` has no `answers` and takes nothing.
const isVerdictTask = (r) => !!(r.acceptance && r.acceptance.verdict === true);
// Only a fix that is in step with the work: its answered review is the work's deciding refutation now (the fix is open or just handed in), or the fix has a live review of its own
// (it is being judged, or was). An older fix whose work has moved on, with no review of its own, takes nothing: after an upgrade mid-run it triggers no step and no exception.
const answersDeciding = (t, up, byId) => {
  if (t.repairs !== up.id || t.run_id !== up.run_id || !Array.isArray(t.answers) || !byId) return false;
  const ofWork = (r) => !!r && isVerdictTask(r) && Array.isArray(r.depends_on) && r.depends_on.some((d) => d === up.id || (byId.get(d) && rootOf(byId.get(d), byId).id === up.id));
  if (!t.answers.some((a) => ofWork(byId.get(a)))) return false;
  if (up.review && up.review.state === 'refuted' && t.answers.includes(up.review.review_id)) return true;
  for (const r of byId.values()) if (isVerdictTask(r) && r.state !== 'cancelled' && Array.isArray(r.depends_on) && r.depends_on.includes(t.id)) return true;
  return false;
};
const inherits = (t, up, byId) => t.acted_by === 'policy' || t.policy_made === true || answersDeciding(t, up, byId) || (t.repairs !== up.id && (isReviewRow(t) || !!(up.review && up.review.review_id === t.id)));
// The policy a task acts under: its own, else that of the work it reviews or the work a policy step made it repair.
function policyOf(task, byId) {
  let t = task;
  for (let n = 0; t && n < 100; n++) {
    const p = parse(t.policy);
    if (p) return p;
    if (t.policy_rev != null) return null; // its plan was amended away (a plan's revision is stamped only by an amend or a plan given at creation): it takes none, not its work's
    const up = byId ? byId.get(t.repairs || (Array.isArray(t.depends_on) && t.depends_on.length === 1 ? t.depends_on[0] : null)) : null;
    t = up && inherits(t, up, byId) ? up : null;
  }
  return null;
}
const rootOf = (task, byId) => { let t = task; for (let n = 0; t.repairs && byId.get(t.repairs) && n < 100; n++) t = byId.get(t.repairs); return t; };

// The run receipt's name for a wake: the exception it is, or null for a routine wake. A task's id when the wake names one.
function exceptionOf(ev) {
  if (ev.exception) return ev.exception;
  switch (ev.event) {
    case 'death': case 'stale': case 'restart_failed': return 'E4';
    case 'budget_pause': return 'E9';
    case 'time_bound': return 'E11'; // the run's time bound (time-wake.cjs): a cap, with its own code beside the budget's E9
    case 'silent': return 'E12'; // a live worker whose stream went quiet with no tool call open (silent-worker.cjs, ADR 0074 amendment 17)
    case 'paused': case 'pre_close': case 'note_refuted': case 'scrub_alarm': return 'E10';
    default: return null;
  }
}

const endedAt = (i) => Number(i.outcome_at ?? i.written_at); // when a merge ended (integration.list `outcome_at`): removing its worktree, as the end of a run does, writes the row again with a later `written_at`
const failing = (r) => ((r && r.checks) || []).filter((c) => c && c.passed === false);
const beside = (c) => (Array.isArray(c.concurrent) ? c.concurrent.length : 0);
const checkName = (c) => (c.kind === 'command' ? `command ${Array.isArray(c.argv) ? c.argv.slice(0, 3).join(' ') : '?'}${c.exit_code != null ? ` exit ${c.exit_code}` : ''}` : c.kind || '?');
// A clean refutation: the review ran, its verdict is the only failing check. The plan answers it (a fix), so it is not an E5.
const cleanRefutation = (r) => r.executable === true && failing(r).length > 0 && failing(r).every((c) => c.kind === 'verdict' && c.executable === true);

// -> the exceptions the rows show now. `snap`: { runId, tasks (task.list rows), integrations, steps (policy.list rows), failures (release_failed events) }.
// Each: { exception, task_id, trigger: { table, id, seq }, field, seq (the wake's), uid (its dedupe key), detail }.
// Whether review R judged the newest fix of the work (or the work itself, when no fix exists). The newest is by creation order, the seq of a fix's FIRST
// version (`firstSeq`, from policy.revisions): a later row on an older fix (a sweep, a worktree record) must not make it look newer. Without the
// versions read (a cut-off or failed read, or a fix missing from it) the order is unknown, and it fails toward waking: E2 is raised, never suppressed.
// A fix round is left on this derived review while `rounds_left` (max_fix_rounds, held to the hard cap, minus the rounds used) is above 0. Past it the plan makes no fix and E2 wakes;
// a further round is the orchestrator's (fix_from_review), which the plan then carries on (inherits, above).
// `extra`: the rounds spent without a fix task (policy-rounds.cjs: fix_eval, fix_run), which spend the same cap.
function fixRoundsLeft(rv, extra = 0) {
  if (rv.rounds_left != null) return rv.rounds_left - extra > 0;
  return !(rv.max_fix_rounds != null && rv.fix_rounds_used + extra >= rv.max_fix_rounds);
}

function finalFixJudged(work, R, tasks, byId, firstSeq) {
  const { isCommitFix } = require('../core/commit-fix.cjs'); // the ask to commit is never reviewed itself: the review of the task it was made for judges it
  const fixes = tasks.filter((t) => t.id !== work.id && t.repairs && !isCommitFix(t) && rootOf(t, byId).id === work.id);
  if (!fixes.length || !fixes.every((t) => firstSeq.has(t.id))) return true;
  const born = (t) => firstSeq.get(t.id);
  const newest = fixes.reduce((a, b) => (born(b) > born(a) ? b : a));
  return Array.isArray(R.depends_on) && R.depends_on.includes(newest.id);
}

// The seq of the task row a release_failed event was written against (its message), or null for an event from before it was recorded.
function rowSeqOf(ev) { try { const m = JSON.parse(ev.message); return m && Number.isFinite(Number(m.seq)) ? Number(m.seq) : null; } catch { return null; } }

function derive(snap) {
  const { runId } = snap;
  const tasks = (snap.tasks || []).filter((t) => t.run_id === runId);
  const byId = new Map((snap.tasks || []).map((t) => [t.id, t]));
  const dependents = new Set(); for (const t of tasks) for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) dependents.add(d);
  const out = [];
  // `fact`: { key, seq } names the fact the wake is about (an evaluation, a review's verdict, a step), so the wake is one per fact and is not sent
  // again when the trigger row is rewritten. `trigger` is the row at derivation; `seq` (the fact's number) makes the interactive wake id stable.
  // `snap.revisions` (policy.revisions: every version's plan revision, from the append-only task rows) says which plan the exception's fact happened
  // under: the revision of the work's version current at the fact's time. A newer version with a higher revision is an amend after the exception,
  // which lifts E1, E2, E5, E6 and E7. It is read from the rows, so a restart and every process agree; a caller with no revisions sees no amend lift.
  const revOf = new Map();
  for (const r of snap.revisions || []) { if (!revOf.has(r.id)) revOf.set(r.id, []); revOf.get(r.id).push(r); }
  const firstSeq = new Map([...revOf].map(([id, vs]) => [id, Number(vs[0].seq)]));
  // The plan revision `id` carried when the fact was written: the fact's own row is the version of `fact.row` whose results hold that evaluation, and
  // the plan is the latest planned version of `id` at or before that seq (one global seq across task rows, so no clock is compared). A fact with no
  // row (a release_failed event) compares the version's write time with the event's; a fact whose row is not in the versions read has no baseline.
  const revAt = (id, fact) => {
    const vs = (revOf.get(id) || []).filter((r) => r.policy_rev != null);
    if (!vs.length) return null;
    let upTo;
    if (fact.rowSeq != null) upTo = (v) => Number(v.seq) <= fact.rowSeq;
    else if (fact.row) {
      const own = (revOf.get(fact.row) || []).find((r) => r.evaluated_at != null && Number(r.evaluated_at) === fact.at);
      if (!own) return null;
      upTo = (v) => Number(v.seq) <= Number(own.seq);
    } else upTo = (v) => Number(v.written_at) <= fact.at;
    let rev = revOf.get(id)[0].policy_rev == null ? 0 : Number(vs[0].policy_rev); // a follow-up's first version has no revision (its plan is inherited): baseline 0, so its first amend (revision 1) lifts
    for (const v of vs) if (upTo(v)) rev = Number(v.policy_rev);
    return rev;
  };
  // What a task waits for: its dependencies and, for a review among them, the works it judged too (core/review-deps.cjs), as in the build gate.
  const RD = require('../core/review-deps.cjs'), depsOf = (x) => [...new Set([...x.depends_on, ...RD.worksBehind(x.depends_on, (i) => byId.get(i))])];
  // When a dependency landed (merged when its plan merges, else its hand-back's evaluation), or null when the rows do not say.
  const landedAt = (d) => {
    const u = byId.get(d);
    if (!u) return null;
    if (!RD.isReview(u) && (policyOf(u, byId) || {}).integrate) { const m = (snap.integrations || []).filter((i) => i.run_id === runId && ['merged', 'evaluated'].includes(i.state) && Array.isArray(i.task_ids) && i.task_ids.includes(d)).map(endedAt).filter(Number.isFinite); return m.length ? Math.max(...m) : null; }
    const t = Number(u.results && u.results.evaluated_at) || Number(u.handoff && u.handoff.at) || null;
    return t;
  };
  // A null-build task is raised only when a dependency landed after the task was made: if every one had landed at creation the orchestrator knew. Unknown times fail toward waking.
  const landedAfterCreate = (x) => {
    if (x.policy_made === true || x.acted_by === 'policy') return true; // a task belay made (a follow-up) was not made by the orchestrator knowing its dependencies
    const made = (revOf.get(x.id) || [])[0];
    if (!made || !Number.isFinite(Number(made.written_at))) return true;
    return depsOf(x).some((d) => { const t = landedAt(d); return t === null || t >= Number(made.written_at); }); // a tie fails toward waking
  };
  const add = (exception, task, trigger, field, detail, fact, extra = {}) => {
    const uid = `${exception}:${field || 'none'}:${fact.key}`;
    let amended = false;
    if (snap.revisions && fact.at != null && AMEND_LIFTS.has(exception)) {
      const was = revAt(task.id, fact), now = task.policy_rev == null ? null : Number(task.policy_rev);
      amended = was !== null && now !== null && now > was;
    }
    out.push({ exception, task_id: task.id, trigger, field: field || 'none', seq: fact.seq, key: fact.key, uid, detail: detail || {}, ...(amended ? { lifted: true } : {}), ...extra });
  };
  const evOf = (t) => ({ key: `${t.id}@${t.results.evaluated_at}`, seq: Number(t.results.evaluated_at) || 0, at: Number(t.results.evaluated_at) || 0, row: t.id });
  const tref = (t) => ({ table: 'task', id: t.id, seq: Number(t.seq) || 0 });
  const fails = snap.failures || [];
  // Under `snap.rounds` (the caps) the failures policy-rounds.cjs carries as rounds are not exceptions while the plan can take them; E2 wakes at the cap.
  const rf = snap.rounds ? RF.ctxOf({ runId, now: snap.now, tasks: snap.tasks, steps: snap.steps, failures: fails, caps: snap.rounds.caps, integrations: snap.integrations }) : null;
  const planFor = (t) => { const plan = policyOf(t, byId); return plan ? { plan, rev: null } : null; };

  // The escalation of a review over several tasks, filed under each planned work it judged with the work's id in the key; false when x is not such a review or judges no planned work.
  const fileManyEscalation = (x) => {
    const es = escalationFact(x);
    const dep = es && isVerdictTask(x) && Array.isArray(x.depends_on) ? x.depends_on : [];
    if (dep.length < 2) return false;
    const roots = new Map(); for (const d of dep) { const w = byId.get(d); if (w && policyOf(w, byId)) roots.set(rootOf(w, byId).id, rootOf(w, byId)); }
    for (const w of roots.values()) add('escalation', w, tref(x), 'none', { ...es.detail, planned: true }, { ...es.fact, key: `${es.fact.key}!${w.id}` }, es.acted ? { lifted: true } : {});
    return roots.size > 0;
  };
  for (const x of tasks) {
    const P = policyOf(x, byId);
    if (!P) { fileManyEscalation(x); continue; } // a review over several tasks has no plan of its own
    const root = rootOf(x, byId);
    const r = x.results || {};
    const own = r.trigger === 'release' && !r.stale && x.handoff && Number(r.evaluated_at) >= Number(x.handoff.at); // belay's own evaluation of a hand-back (not one judged under an acceptance since amended: policy-rounds.cjs action)
    // E5 / E6: the hand-back's evaluation.
    if (own && x.state === 'released' && !cleanRefutation(r) && !r.passed) {
      const a = rf ? RF.action(x, P, rf) : null;
      const ran = failing(r).filter((c) => beside(c) > 0);
      if (a && a.cap) add('E2', root, tref(x), 'fix', { cause: a.cause, task: x.id, used: a.used, max: a.max, last: a.last }, evOf(x));
      else if (a) { /* the plan carries it: a step is due or in flight, or waits for the run's other evaluations */ }
      else if (CS.firstNoStart(r.checks)) { const ns = CS.firstNoStart(r.checks); add('E5', root, tref(x), null, { no_start: ns.name, run_level: ns.run_level, task: x.id }, evOf(x)); } // a check whose command cannot start: no builder can fix it (core/check-start.cjs)
      else if (ran.length) add('E6', root, tref(x), null, { concurrent: ran.map((c) => ({ name: checkName(c), n: beside(c) })), task: x.id }, evOf(x));
      else add('E5', root, tref(x), null, { executable: r.executable !== false, failing: failing(r).map(checkName), task: x.id, ...((MR.isMade(x) && x.depends_on.length > 1) || MR.contradicts(x) ? { left_out: MR.leftOut(x) } : {}) }, evOf(x)); // a review the orchestrator made over several tasks says which it left out; any review that held with a blocking finding says so
    } else if (own && x.state === 'done' && r.flaky && !rf) add('E6', root, tref(x), null, { flaky: true, task: x.id }, evOf(x));
    // E13: the run's merge checks did not finish inside the evaluation's budget. The task is done on its own checks; the merge runs them with its own budget. Not halting.
    if (own && x.state === 'done' && Array.isArray(r.run_level_unfinished) && r.run_level_unfinished.length) add('E13', root, tref(x), null, { task: x.id, merges: require('./stall-quiet.cjs').plansToMerge(x, byId), commands: r.run_level_unfinished.map((c) => require('../core/check-dedup.cjs').label(c.argv, 40)) }, evOf(x));
    // A done hand-back that committed nothing, with no round left (policy-rounds.cjs commitAction).
    if (rf && own && x.state === 'done') { const ca = RF.commitAction(x, P, rf); if (ca && ca.cap) add('E2', root, tref(x), 'fix', { cause: ca.cause, task: x.id, used: ca.used, max: ca.max, last: ca.last }, evOf(x)); }
    // escalation (ADR 0074 amendment 4, not an E-code): a worker's hand-back asks for the orchestrator (`result.escalate: { kind, reason }`).
    // It always wakes, planned task or not, and halts the task's planned steps until the orchestrator acts on the task after the hand-back
    // (re-assigns, cancels, amends or evaluates it to done) or amends its plan. The reason is the worker's words: quoted, cut, never an instruction.
    const es = escalationFact(x);
    // A reviewer's escalation is filed under the work it judged, as a fix's is under its work, so an amend of the work's plan lifts it and the done wake can follow.
    // A review over several tasks speaks once per judged work (review-trigger.cjs), so its escalation is filed under each of them: fileManyEscalation.
    if (!fileManyEscalation(x)) { const j = es && isVerdictTask(x) && Array.isArray(x.depends_on) && x.depends_on.length === 1 ? byId.get(x.depends_on[0]) : null; if (es) add('escalation', j ? rootOf(j, byId) : root, tref(x), 'none', { ...es.detail, planned: true }, es.fact, es.acted ? { lifted: true } : {}); }
    // E5: a release evaluation that ended without a result (a queue refusal, an error): the ledger's release_failed events.
    if (x.state === 'released' && x.handoff && !(rf && own) && !(r.stale && r.trigger === 'release' && Number(r.evaluated_at) >= Number(x.handoff.at))) {
      const a = rf ? RF.action(x, P, rf) : null;
      for (const f of fails) if (f.task_id === x.id && f.code !== 'E_CANCELLED' && Number(f.written_at) >= Number(x.handoff.at)) {
        const fact = { key: `${x.id}!${f.id}`, seq: Number(f.seq) || 0, at: Number(f.written_at) || 0, rowSeq: rowSeqOf(f) };
        if (a && a.cap) add('E2', root, tref(x), 'fix', { cause: a.cause, task: x.id, used: a.used, max: a.max, last: a.last }, fact);
        else if (!a) add('E5', root, tref(x), null, { executable: true, failing: [], error: f.code === 'E_COMMIT' && x.handoff.commit && x.handoff.commit.error ? `E_COMMIT: ${reviewWake.qLine(x.handoff.commit.error, Infinity, '(more: task_list task_ids view debug)')}` : f.code, task: x.id }, fact);
      }
    }
    // E1 build (rc.6): the plan sets `build` to null, so building is the orchestrator's; once an open, unleased task's dependencies have landed (done, and
    // merged when their plan merges) nothing else would tell it the task is ready. A task with no dependencies is not raised: the orchestrator made it knowing it is its own.
    if (P.build === null && !x.repairs && !isReviewRow(x) && x.state === 'open' && !x.lease && Array.isArray(x.depends_on) && x.depends_on.length && depsOf(x).every((d) => { const u = byId.get(d); return !!u && u.state === 'done' && (RD.isReview(u) || !(policyOf(u, byId) || {}).integrate || mergedOk(u)); }) && landedAfterCreate(x)) add('E1', root, tref(x), 'build', { task: x.id }, { key: `${x.id}!build`, seq: Number(x.seq) || 0 });
    // E1, a work `done` outside the plan: no hand-back before its evaluation (the orchestrator evaluated a tree still being worked), so the plan takes no review or merge
    // step on it and nothing else would say so. One evaluated at or after its latest hand-back is the plan's own (policy-exec.cjs isRelease) and is not this.
    const unleased = !(x.lease && !x.lease.released_at && x.holder_pid_alive !== false); // a task re-leased for a round is being edited: an evaluation of it is not its hand-back's
    const planOwn = r.trigger === 'release' || (x.state === 'done' && unleased && x.handoff && Number(r.evaluated_at) >= Number(x.handoff.at));
    if (x.state === 'done' && r.evaluated_at != null && !planOwn && !x.repairs && !isReviewRow(x) && (P.review || P.integrate) && !x.review && !(x.integration && x.integration.state !== 'not_merged') && !dependents.has(x.id)) {
      add('E1', root, tref(x), 'outside_plan', { task: x.id }, evOf(x));
    }
    // E1, work done with no review step in the plan, until the orchestrator has merged it (landedWhole); a fix done with no re_review.
    if ((own || (x.state === 'done' && planOwn && r.trigger !== 'release')) && x.state === 'done' && !isReviewRow(x) && !dependents.has(x.id)) {
      if (!x.repairs && !P.review && !landedWhole(x, tasks, byId, snap.integrations)) add('E1', root, tref(x), 'review', { task: x.id }, evOf(x));
      if (x.repairs && !P.re_review) add('E1', root, tref(x), 're_review', { task: x.id }, evOf(x));
    }
    // E1 re_review, a fix the orchestrator made by hand (task.create with `repairs`: no plan, no answer) done with no review: the work's review is
    // pending, not held (core review-state.cjs unreviewed_fix), and nothing else would say so. Filed under the work; reviewing the fix clears it.
    const uf = !x.repairs && !isReviewRow(x) && x.review && x.review.unreviewed_fix ? byId.get(x.review.unreviewed_fix) : null;
    // Not when the fix carries its own plan naming re_review and its evaluation is the plan's own (the step the executor takes, policy-exec.cjs re_review): the plan
    // reviews it, so there is nothing to tell. A plan with no re_review is the existing E1 above (same key), and a fix evaluated outside the plan is told here.
    const reviewedByItsPlan = !!uf && (policyOf(uf, byId) || {}).re_review === 'refuter' && require('./build-gate.cjs').isRelease(uf) && !(snap.steps || []).some((s) => s.step === 're_review' && s.trigger_id === uf.id && (s.outcome === 'done' || s.outcome === 'superseded')); // only while the plan's claim is not finished: its review cancelled, nothing else would retake it
    if (uf && !reviewedByItsPlan && uf.results && uf.results.evaluated_at != null) add('E1', root, tref(uf), 're_review', { task: uf.id, unreviewed: true }, evOf(uf));
    // The review's verdict, on the work it judges (task.review is derived on the work and its fixes).
    const rv = x.review;
    if (!x.repairs && rv && (rv.state === 'refuted' || rv.state === 'holds')) {
      const R = byId.get(rv.review_id);
      if (!R || R.run_id !== runId || !(R.results && (R.results.trigger === 'release' || require('../core/review-verdicts.cjs').byHand(R)))) continue;
      const facts = reviewWake.reviewOf(RT.viewOf(R, x, byId, rootOf)); // a review over several tasks speaks, for this work, with its own verdict
      if (!facts) continue;
      const titles = facts.blocking.titles.concat(facts.should_fix.titles);
      const fact = RT.many(R) ? { ...evOf(R), key: `${evOf(R).key}!${x.id}` } : evOf(R); // the review's verdict, by its evaluation; a review over several tasks speaks once per task, so each task's wake has its own key
      const tg = RT.trigger(R, x); // the claim key of the plan's step on this work (review-trigger.cjs)
      if (rv.state === 'refuted') {
        if (RT.many(R) && x.integration && x.integration.state === 'merged') add('E1', x, tg, 'fix', { review: R.id, titles, merged: true }, fact); // a review over several tasks judged again refutes work already on the branch: the plan makes no fix for merged work (policy-exec.cjs), so the orchestrator is told
        else if (!P.fix) add('E1', x, tg, 'fix', { review: R.id, titles }, fact);
        // E2 is a review REFUTED with no rounds left: the refute of the final allowed fix's re-review. While a newer fix than the one this review judged exists,
        // the last allowed round has not been reviewed yet, so the refute is not the cap.
        else if (!fixRoundsLeft(rv, rf ? RF.stepRounds(rf, x.id) : 0) && finalFixJudged(x, R, tasks, byId, firstSeq)) add('E2', x, tg, 'fix', { review: R.id, titles, used: rv.fix_rounds_used + (rf ? RF.stepRounds(rf, x.id) : 0), max: rv.max_fix_rounds, hard: rv.fix_hard_cap == null ? null : rv.fix_hard_cap, hard_left: rv.fix_hard_cap_left == null ? null : Math.max(0, rv.fix_hard_cap_left - (rf ? RF.stepRounds(rf, x.id) : 0)) }, fact);
      } else if (facts.should_fix.n > 0 && (!P.follow_up || P.follow_up === 'wake') && !(rv.follow_ups && rv.follow_ups.length) && !(x.integration && x.integration.state === 'merged') && (!RT.many(R) || RT.shouldFixFor(R, x, byId, rootOf))) { // a review over several tasks wakes only for the tasks its should-fix findings concern (finding-scope.cjs)
        add('E7', x, tg, P.follow_up ? 'follow_up' : 'none', { review: R.id, n: facts.should_fix.n, titles: facts.should_fix.titles }, fact);
      }
      if (rv.state === 'holds' && !P.integrate && x.state === 'done' && !(x.integration && x.integration.state === 'merged')) add('E1', x, tg, 'integrate', { review: R.id }, fact);
    }
  }

  // E3: a conflict at a policy integrate. Active while it is the newest integration row naming any of its tasks.
  const ints = snap.integrations || [];
  for (const i of ints) {
    if (i.run_id !== runId || i.state !== 'conflict' || i.acted_by !== 'policy') continue;
    const ids = Array.isArray(i.task_ids) ? i.task_ids : [];
    const at = (i.conflict && i.conflict.task_id) || ids[0]; // a later merge of that task supersedes it; task_ids are cumulative, so a later row naming other tasks does not
    if (ints.some((o) => o.id !== i.id && Number(o.began_seq ?? o.seq) > Number(i.began_seq ?? i.seq) && (Array.isArray(o.task_ids) ? o.task_ids : []).includes(at))) continue;
    const m = rf ? RF.mergeAction(i, rf, planFor) : null;
    if (m && (m.step || m.answered)) continue; // the plan takes it: a fix task for the builder, or one is already out for this conflict and the merge is retried after it
    if (m && m.cap) { add('E2', m.root, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'fix', { cause: m.cause, task: m.task.id, used: m.used, max: m.max, last: m.last, ...(m.conflict ? { conflict: true } : {}) }, { key: i.id, seq: Number(i.seq) || 0 }); continue; }
    const tid = (i.conflict && i.conflict.task_id) || ids[0];
    const t = byId.get(tid) || { id: tid };
    add('E3', byId.get(tid) ? rootOf(t, byId) : t, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'integrate', { files: i.conflict && Array.isArray(i.conflict.files) ? i.conflict.files.length : null, task: tid }, { key: i.id, seq: Number(i.seq) || 0 });
  }

  // E13 (merge): the newest merge's checks did not finish inside the call's budget. Not a failure and not a halt: no fix round is made; integrate again re-runs the unfinished checks.
  for (const i of ints) {
    if (i.run_id !== runId || i.state !== 'evaluated' || i.passed === false || i.into_branch !== `belay/integrate/${runId}`) continue;
    const un = require('../core/integration-checks.cjs').unfinishedOf(i.checks);
    if (!un.length || (rf && i.acted_by === 'policy' && RF.rerunMergeAction(i, rf, planFor))) continue; // the plan re-checks it first: E13 wakes only if that cannot finish either
    if (!un.length || ints.some((o) => o.id !== i.id && o.run_id === runId && o.into_branch === i.into_branch && Number(o.began_seq ?? o.seq) > Number(i.began_seq ?? i.seq) && !['failed', 'conflict', 'abandoned'].includes(o.state))) continue;
    const ids = Array.isArray(i.task_ids) ? i.task_ids : [], tid = ids[ids.length - 1], t = byId.get(tid) || { id: tid };
    add('E13', byId.get(tid) ? rootOf(t, byId) : t, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'merge', { merge: true, again: i.acted_by === 'policy' && !!i.trigger && i.trigger.table === 'integration' && !un.some((c) => c.cancelled), task: tid, commands: un.map((c) => require('../core/check-dedup.cjs').label(c.argv, 40)) }, { key: i.id, seq: Number(i.seq) || 0 });
  }

  // E14: a merge the user made by hand left the run's branch red. The plan carries only its own merges, and the run is not done on a red head: without this nobody hears of it. Not a halt.
  const hand = require('./hand-merge.cjs').redByHand(ints, runId);
  if (hand) {
    const i = hand.integration, t = byId.get(hand.task);
    add('E14', t ? rootOf(t, byId) : { id: hand.task }, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'merge', { merge: i.id, commands: hand.commands }, { key: i.id, seq: Number(i.seq) || 0 });
  }

  // Integration checks that failed, with no round left: the cap (the plan takes them while a round is left, as a fix_checks step).
  if (rf) for (const i of ints) {
    const m = i.run_id === runId && i.state === 'evaluated' ? RF.mergeAction(i, rf, planFor) : null;
    if (m && m.cap) add('E2', m.root, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'fix', { cause: m.cause, task: m.task.id, used: m.used, max: m.max, last: m.last, time_only: require('./failure-words.cjs').moreTime(i.checks) }, { key: i.id, seq: Number(i.seq) || 0 }); // time_only: another act lifts it (explain.cjs mergeExit)
    if (m && m.no_start) add('E5', m.root, { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, 'merge', { no_start: m.no_start, merge: i.id, task: m.task.id, ...(m.failed_since ? { failed_since: true } : {}) }, { key: i.id, seq: Number(i.seq) || 0 }); // a merge check that cannot start: no round for it
  }

  // E8 (and E2 when the fix was refused for the cap): a policy step finished `exception`. Sent once, whenever it is read; it halts the task until a
  // task row the orchestrator wrote after the step (`lifted` says so), so the wake does not depend on how soon the orchestrator acts.
  for (const s of [...(snap.steps || []), ...require('./review-panel.cjs').cancelledEntries(snap.steps, byId, runId)]) { // a panel entry's review the operator cancelled is a failed entry too
    if (s.run_id !== runId || s.outcome !== 'exception' || !s.task_id) continue;
    const t = byId.get(s.task_id);
    const trigger = { table: s.trigger_table, id: s.trigger_id, seq: Number(s.trigger_seq) || 0 };
    const cap = /E_FIX_ROUNDS|fix_notice/.test(String(s.error || ''));
    const trig = cap && s.trigger_table === 'task' ? byId.get(s.trigger_id) : null; // the refused fix's trigger is the refuted review (or, for a review over several tasks, the work at the review's seq), and the wake is filed under the work it judged
    const R = trig && !isReviewRow(trig) ? (trig.review && byId.get(trig.review.review_id)) || null : trig;
    const judged = R && Array.isArray(R.depends_on) && R.depends_on.length === 1 ? byId.get(R.depends_on[0]) : null;
    const root = judged ? rootOf(judged, byId) : t ? rootOf(t, byId) : { id: s.task_id };
    // The orchestrator acted on the failed step: it amended the plan (policy_rev moved), cancelled or re-assigned the task, or made a fix or review of it.
    // A task row alone is not an act: the run's own evaluation, a worktree record, a dead holder's release and a policy step all write task rows too.
    const end = Number(s.finished_at || s.at);
    const byOrch = (o0) => { const o = o0 && require('../core/follow-up-request.cjs').real(o0); return !!o && o.acted_by !== 'policy' && o.written_by === 'orchestrator' && Number(o.written_at) > end; }; // a request for one more follow-up re-versions a review row: judged by the version it replaced, it neither lifts a halt nor hides an act made before it
    const cutMerge = (s.step === 'integrate' || s.step === 'rerun_merge') && /^interrupted: /.test(String(s.error || '')); // a merge that ended with its process (policy-exec.cjs sweep): the work may be on the branch, so the merge made again finds it there already
    const orchestratorRow = !!t && (t.policy_rev != null && s.policy_rev != null && Number(t.policy_rev) !== Number(s.policy_rev)
      || (byOrch(t) && (t.state === 'cancelled' || t.state === 'assigned'))
      || ((MERGE_SIDE.has(s.step) || cutMerge) && (snap.integrations || []).some((o) => o.run_id === runId && o.into_branch === `belay/integrate/${runId}` && o.passed === true && endedAt(o) > end && (((cutMerge || /^E_RED_HEAD/.test(String(s.error || ''))) && Array.isArray(o.task_ids) && o.task_ids.includes(root.id)) || (Array.isArray(o.merged) ? o.merged : []).some((m) => m && !m.already && (m.task_id === root.id || (byId.get(m.task_id) && rootOf(byId.get(m.task_id), byId).id === root.id)))))) // only a merge into the run's own integration branch answers a failed step (a merge into another branch leaves the run's head as it was); an E_RED_HEAD (a head nothing fixes) and a merge cut short are answered by a later merge that passes with the task on it; any other: a later merge that put the work (or a fix of it) on the branch and passed its checks, the orchestrator's own included; the cumulative task_ids say nothing
      || tasks.some((o) => byOrch(o) && o.id !== root.id && (o.repairs === root.id || (Array.isArray(o.depends_on) && o.depends_on.includes(root.id)))));
    if (cap && s.step === 'fix') add('E2', root, trigger, 'fix', { step: s.step, error: s.error }, R && R.results ? (trig !== R ? { ...evOf(R), key: `${evOf(R).key}!${trig.id}` } : evOf(R)) : { key: `step${s.seq}`, seq: Number(s.seq) }, { lifted: !!orchestratorRow });
    else if (/^E_BUDGET/.test(String(s.error || ''))) add('E9', root, trigger, s.step, { step: s.step, error: s.error }, { key: `step${s.seq}`, seq: Number(s.seq) }, { lifted: true }); // a step refused at the budget's soft threshold (policy-budget.cjs): the wake is the budget's, and it halts nothing
    else add('E8', root, trigger, s.step, { step: s.step, error: s.error, ...doneLift(root, s.step) }, { key: `step${s.seq}`, seq: Number(s.seq) }, { lifted: !!orchestratorRow });
  }
  return out.filter((e, i) => out.findIndex((o) => o.uid === e.uid) === i); // one exception per trigger: the rows' E2 and a refused fix's E2 are one
}

// The tasks a halt covers: the task and the fixes that repair it.
function haltScope(taskId, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ids = new Set([taskId]);
  for (const t of tasks) if (rootOf(t, byId).id === taskId) ids.add(t.id);
  return ids;
}
// The task ids the executor takes no step on: the scope of every active E1 to E8.
function haltedIds(exceptions, tasks) {
  const out = new Set();
  const gone = (e) => { const t = tasks.find((o) => o.id === e.task_id); return !!t && t.state === 'cancelled'; }; // a cancelled task is dropped: nothing halts on it
  for (const e of exceptions) if (HALTING.has(e.exception) && !e.lifted && !gone(e)) for (const id of haltScope(e.task_id, tasks)) out.add(id);
  return out;
}

const cut = (s, max) => require('./wake-fit.cjs').wordCut(s, max); // the middle is cut at a word boundary: an id in it is whole or absent
const list = (a) => a.map((t) => `"${t}"`).join('; ');
// The wake text. Head first (kind, task, trigger, field), then the facts; only the facts give way to the cap.
// The text with the delivery ref inside the cap (wake-fit.cjs CAP): the head names its ids whole; when the facts do not fit under the full head, the trigger (the longest part) is left out.
function textOf(e) { const t = textWith(e, false); return (t.lost ? textWith(e, true) : t).text; }
function textWith(e, short) {
  let core = null; // what the text cannot do without (its remedy); when it does not fit under the full head, the head without its trigger is tried
  let tight = false; // the quoted middle had too little room to say anything: the head without its trigger is tried
  const d = e.detail;
  if (e.exception === 'escalation') return { text: require('./wake-fit.cjs').escalationText(e, cut) };
  if (e.exception === 'E1' && d.merged) { // a review over several tasks refuted work already merged: the facts and what works come first, the ids (whole or not at all) last
    const facts = [`belay: exception E1, field ${e.field}. Merged work refuted: no fix made or planned. fix_from_review with worker_id makes one; review and merge it.`, `belay: exception E1, field ${e.field}. Merged work refuted: no fix made or planned. fix_from_review with worker_id; review and merge it.`];
    for (const t of [` Task ${e.task_id}, review ${d.review}.`, ` Task ${e.task_id}.`, ` ${e.task_id}.`, '']) { const fact = facts.find((f) => bytes(f + t + ' Halted.') <= CAP); if (fact || !t) return { text: `${fact || facts[0]}${t}${HALTING.has('E1') ? ' Halted.' : ''}` }; } // the ids whole or not at all; the wording gives way before an id does
  }
  const e2 = e.exception === 'E2' && !d.cause && e.trigger.id === d.review; // the refuted review's cap: the trigger is that review, which the detail names, so the head leaves it out and the counts and guidance come first
  const head = e2 ? `belay: exception E2, task ${e.task_id}, field ${e.field}.` : `belay: exception ${e.exception}, task ${e.task_id},${short ? '' : ` trigger ${e.trigger.table}:${e.trigger.id}:${e.trigger.seq},`} field ${e.field}.`;
  const halt = HALTING.has(e.exception) ? ' Halted.' : '';
  const titles = Array.isArray(d.titles) && d.titles.length ? ` ${list(d.titles)}.` : '';
  const room0 = CAP - bytes(head) - bytes(halt);
  const lab = (t, need) => (bytes(head) + bytes(` Task ${t}`) + need + bytes(halt) > CAP ? 'The task' : `Task ${t}`); // an id is named whole or not at all
  let body;
  switch (e.exception) {
    case 'E1': body = d.unreviewed ? ' Unreviewed fix: review it (depends_on it) or merge.' : e.field === 'outside_plan' ? (core = short ? null : ' Evaluated outside the plan, before any hand-back or while a worker holds it: review and merge it yourself.', [' Evaluated outside the plan, before any hand-back or while a worker holds it: review and merge it yourself.', ' Evaluated outside the plan: review and merge it yourself.'].find((x) => bytes(x) <= room0) || ' Outside the plan: review and merge it yourself.') : (() => { const mine = ` The plan has no ${e.field} step for this.`, fix = e.field === 'fix' ? ' fix_from_review makes the fix; assign it.' : '', jud = e.detail && e.detail.review && e.trigger.id !== e.detail.review ? ` Review ${e.detail.review} judged several tasks.` : ''; core = mine + fix; return mine + (bytes(mine + jud + fix) <= room0 ? jud : '') + fix; })(); break;
    case 'E2': {
      if (d.cause) { core = ` ${d.conflict ? 'Conflict bound' : 'Fix cap'} ${d.used}/${d.max}; ${d.cause}`; body = `${core}${d.last ? `: ${reviewWake.q(d.last, Infinity)}` : ''}.`; break; }
      const counts = ` Fix cap reached${d.used != null ? ` (${d.used} used${d.max != null ? ` of ${d.max}` : ''})` : ''}.`;
      const lead = d.hard == null ? '' : ` Hard cap ${d.hard}, ${d.hard_left} left;`;
      // The counts and the guidance come first and are never cut: the longest wording that fits is used (a further fix is possible, how many the hard cap allows, who assigns it).
      const guides = d.hard != null && d.hard_left <= 0 ? [` Hard cap ${d.hard} spent: no further fix is possible.`]
        : d.hard == null && d.used == null ? ['']
        : [`${lead} fix_from_review adds one; plan assigns unless worker_id.`, `${lead} fix_from_review adds one; worker_id names who.`, `${lead} fix_from_review adds one.`];
      const err = d.error ? ` ${d.error}` : '';
      const g = guides.find((x) => bytes(counts + x + err) <= room0) || guides[guides.length - 1];
      body = counts + g + err; core = counts + g;
      break;
    }
    case 'E3': core = ' Integrate conflict.'; body = ` Integrate conflict on ${lab(d.task, 40).replace(/^(.)/, (c) => c.toLowerCase())}${d.files != null ? ` (${d.files} file${d.files === 1 ? '' : 's'})` : ''}.`; break;
    case 'E5': if (d.no_start) { // the command's name and the way out; the reason gives way first
        const nm = reviewWake.q(d.no_start.split(/[\\/]/).pop() || d.no_start, 24), of = d.task && !names(head, d.task) ? ` of ${d.task}` : '', out = d.merge ? 'Replace merge_checks, then integrate.' : d.run_level ? 'Replace merge_checks, then task_evaluate.' : 'Amend the acceptance, then task_evaluate.';
        const long = out.replace('merge_checks,', 'merge_checks (locked: ask the user),'), last = ` Check ${nm} cannot start. ${out}`; // merge checks the user locked are the user's to change
        const tiers = [` Check ${nm}${of} cannot start: checks run without a shell. ${long}`, ` Check ${nm}${of} cannot start. ${long}`, ` Check ${nm}${of} cannot start: checks run without a shell. ${out}`, ` Check ${nm}${of} cannot start. ${out}`, ` Check ${nm} cannot start. ${long}`, last]; // the task to evaluate again is named as long as it fits
        body = tiers.find((t) => bytes(t) <= room0) || last; core = last; break;
      } { const who = names(head, d.task) ? 'The' : lab(d.task, 30); core = ` ${who} evaluation failed.`; /* the head names the task already (as task and as trigger): its id, as long as its work's, is not said a third time */ const who2 = d.executable === false && d.left_out && room0 - bytes(` ${who} evaluation could not judge: .`) < 40 ? 'The' : who; /* the id gives way to the count and the pointer */ const lj = Math.min(140, room0 - bytes(` ${who2} evaluation could not judge: .`)); tight = d.executable === false && !!d.left_out && lj < 40; body = d.executable === false ? ` ${who2} evaluation could not judge${d.left_out ? `: ${quoteIds(require('./wake-fit.cjs').leftCut(reviewWake.clean(d.left_out, Infinity), Math.max(lj - 2, 8), endCut))}` : ''}.` : ` ${who} evaluation failed${d.error ? ` (${d.error})` : ''}${d.failing && d.failing.length ? `: ${d.failing.join(', ')}` : ''}.`; break; }
    case 'E6': core = ' The task failed beside other evaluations.'; body = d.flaky ? ` ${lab(d.task, 40)} passed on a retry (flaky).` : ` ${lab(d.task, 60)} failed beside other evaluations: ${d.concurrent.map((c) => `${c.name} (with ${c.n})`).join(', ')}.`; break;
    case 'E13': if (d.merge) { core = ' Merge checks did not finish (not failed); the head is not checked.'; /* not a halt in belay's sense, but work after the head waits and the run is not done: every tier says the head is unchecked and what to do */ const mt = d.again ? [[' Merge checks did not finish again: ', '. Head unchecked, work on it waits; integrate again. A check over the 540 s budget never finishes: split it in merge_checks.'], [' Unfinished again: ', '. Head unchecked; integrate again; split a check over 540 s.'], [' Unfinished: ', '. Head unchecked; integrate again; split a >540 s check.']] : [[' Merge checks did not finish: ', '. Not failed; head unchecked, work on it waits; integrate again re-runs these.'], [' Unfinished merge checks: ', '. Head unchecked, work on it waits; integrate again.'], [' Unfinished: ', '. Head unchecked; integrate again.']], [pre, post] = mt.find(([a, b]) => room0 - bytes(a) - bytes(b) >= 24) || mt[2]; tight = room0 - bytes(pre) - bytes(post) < 24 || (!!d.again && post === mt[2][1]); /* a check cut twice is told to split it: the head without its trigger is tried when only the last tier fits */ body = `${pre}${cut(`${d.commands.slice(0, 2).join('; ')}${d.commands.length > 2 ? `; +${d.commands.length - 2}` : ''}`, Math.max(8, room0 - bytes(pre) - bytes(post)))}${post}`; break; } else { const next = d.merges ? "the plan's merge runs them" : 'they run when it is merged'; core = ` The task is done; its run merge checks did not finish. Not a halt; ${next}.`; const who = lab(d.task, 100), dn = who === 'The task' ? ' is done; ' : ' done; '; const tiers = [[` ${who}${dn}its run merge checks did not finish: `, `. Not a halt; ${next}.`], [` ${who}${dn}its run merge checks did not finish: `, '. Not a halt.'], [' Done; its merge checks did not finish: ', '. Not a halt.']], [pre, post] = tiers.find(([a, b]) => room0 - bytes(a) - bytes(b) >= 24) || tiers[2]; tight = room0 - bytes(pre) - bytes(post) < 24; body = `${pre}${cut(`${d.commands.slice(0, 2).join('; ')}${d.commands.length > 2 ? `; +${d.commands.length - 2}` : ''}`, Math.max(8, room0 - bytes(pre) - bytes(post)))}${post}`; break; } // the commands give way, the way out stays
    case 'E14': { // the full head's trigger names the merge; the short head has none, so the text names it, whole or not at all. The check gives way, the way out stays
      const post = '. task_create tree_of this task, task_assign, integrate.', pres = [short ? ` Hand merge ${d.merge} red: ` : " User's hand merge left the branch red: ", " User's hand merge is red: "];
      const pre = room0 - bytes(pres[0]) - bytes(post) >= (short ? 16 : 24) ? pres[0] : pres[1],room = room0 - bytes(pre) - bytes(post);
      tight = room < 24;
      body = `${pre}${cut(`${d.commands[0]}${d.commands.length > 1 ? `; +${d.commands.length - 1}` : ''}`, Math.max(8, room))}${post}`;
      break;
    }
    case 'E7': { const rv = bytes(head) + bytes(` Review ${d.review}`) + 40 + bytes(halt) > CAP ? 'The review' : `Review ${d.review}`; core = ` The review holds with ${d.n} should-fix.`; body = ` ${rv} holds with ${d.n} should-fix.${titles}`; break; }
    case 'E9': core = ` Step ${d.step} not taken:`; body = ` Step ${d.step} not taken: ${clean(d.error)}.`; break;
    case 'E8': { const rr = require('./review-refused-wake.cjs').of(d, room0, bytes); if (rr) { body = rr.body; core = rr.core; tight = rr.tight; break; } /* a refused review: the reviewer, the reason and the way out */ const sk =(d.step !== 'fix_checks' || d.lift) && /^\S+ (\S+) ((?:stopped|killed) by [^;]+); (task_assign the task|lifted by [^;]+)( \([^)]*\))?/.exec(String(d.error || '')); /* a kill and an unrecorded stopper are told the same way */ if (sk) { /* a stop belay does not undo: who stopped it and the way out come first, the id (which can be 64 characters) takes what is left. The way out is never cut: on done work the lift words whole (the step is in the head's field); else task_assign, which lifts the halt (a restart alone lifts nothing), its note on the restart first to go, then the step, then the stopper */ const tiers = d.lift ? [` Step ${d.step} failed: ${sk[2]}; ${d.lift}`, ` ${sk[2]}; ${d.lift}`, ` ${d.lift.replace(/^(.)/, (ch) => ch.toUpperCase())}`] : [` Step ${d.step} failed: ${sk[2]}; ${sk[3]}${sk[4] || ''}`, ` Step ${d.step} failed: ${sk[2]}; ${sk[3]}`, ` ${sk[2]}; ${sk[3]}`, ` ${sk[3]}`]; const lead0 = tiers.find((t) => bytes(t) + 1 <= room0) || tiers[tiers.length - 1]; const rest = room0 - bytes(lead0) - 1; core = d.lift ? (lead0 === tiers[0] ? lead0 : tiers[1]) : tiers[1]; /* under the full head the stopper and the way out must fit, or the trigger gives way; the stopper goes only when the head without its trigger has no room for it either */ body = `${lead0}${rest >= bytes(sk[1]) + 3 ? ` (${sk[1]})` : ''}.`; break; } const rh = /^E_RED_HEAD: (\S+) (\S*) (\S+)( default_timeout( run)?)?$/.exec(String(d.error || '')); if (rh && rh[4]) { /* only belay's default time limit made the head red: the check needs a longer one, not a fix */ const way = `give it ${require('./failure-words.cjs').TIME_WAY[rh[5] ? 'run' : 'task']}`; const tiers = [` Head ${rh[2]}: a check of ${rh[3]} stopped at belay's default 120 s: ${way}${rh[5] ? '. A locked list is the user\'s to change' : ', and in merge_checks for later merges'}.`, ` A check of ${rh[3]} stopped at the default 120 s: ${way}.`, ` A check stopped at the default 120 s: ${way}.`, ` Cut at the default 120 s: ${way.slice('give it '.length)}.`]; body = tiers.find((t) => bytes(t) + 1 <= room0) || tiers[3]; core = body === tiers[3] ? tiers[3] : tiers[2]; tight = body === core; break; } if (rh) { /* a merge whose merged head fails the check of a task that nothing fixes (no plan, or a plan with no fix step): the task, the merge and the head, then the way out; the merge id and the head give way first, the task and the way out never */ const [, mi, hd, tk] = rh, way = 'task_create tree_of this task, task_assign, then integrate', short = 'task_create tree_of this task, task_assign, integrate'; const tiers = [` Step integrate failed: merge ${mi} (head ${hd}) fails the own check of ${tk}, which nothing fixes: ${way}.`, ` Merge ${mi} (head ${hd}) fails the check of ${tk}, which nothing fixes: ${way}.`, ` Head ${hd} fails the check of ${tk}, which nothing fixes: ${way}.`, ` ${tk}'s check fails the head: ${short}.`, ` The merged head fails a check: ${short}.`]; body = tiers.find((t) => bytes(t) + 1 <= room0) || tiers[tiers.length - 1]; core = tiers[3]; tight = body === tiers[tiers.length - 1]; break; } const uc = d.step === 'integrate' && require('./wake-fit.cjs').changesBody(d.error, room0 - bytes(` Step ${d.step} failed: `) - 1); if (uc) { body = ` Step ${d.step} failed: ${uc}.`; core = body; break; } const sh = d.step === 'integrate' && require('./wake-fit.cjs').sharerBody(d.error, room0 - bytes(` Step ${d.step} failed: `) - 1); if (sh) { body = ` Step ${d.step} failed: ${sh}.`; core = ` Step ${d.step} failed: sharer ${String(d.error).split('; sharer ').pop()} not held`; break; } const fc = d.step === 'fix_checks'; const lead = fc ? ` ${d.step}: ` : ` Step ${d.step} failed: `; tight = fc ? bytes(clean(d.error)) + bytes(lead) + 1 > room0 : room0 - bytes(lead) - 1 < 80; if (!fc) core = `${lead}${String(d.error || '').split(' ')[0]}`; body = `${lead}${fc ? clean(d.error) : endCut(d.error, room0 - bytes(lead) - 1)}.`; break; } // fix_checks writes its deciding fact first (repair's recipe); any other step keeps its code and the END of its cause: a git or check failure names itself last
    default: body = '';
  }
  const room = CAP - bytes(head);
  const keep = bytes(halt) <= room ? halt : ''; // the facts give way to the cap before the halt notice does
  if (e2) { // the counts and the guidance are in; the review's id (whole or not at all), then the finding titles, take what is left
    const rv = d.review ? ` Review ${d.review}.` : '';
    if (rv && bytes(body) + bytes(rv) + bytes(keep) <= room) body += rv;
    const kept = []; // whole titles only, as many as fit: a cut would take the guidance's end with it
    for (const t of (Array.isArray(d.titles) ? d.titles : [])) { if (bytes(`${body} ${list([...kept, t])}.`) + bytes(keep) <= room) kept.push(t); else break; }
    if (kept.length) body += ` ${list(kept)}.`;
  }
  return { text: cut(`${head}${reviewWake.qcut(body, room - bytes(keep), cut)}${keep}`, CAP), lost: (tight || bytes(core == null ? body : core) + (bytes(body) > room - bytes(keep) ? 4 : 0) > room - bytes(keep)) && !short };
}
// On done work a restart or an assign lifts nothing (the core refuses the assign): the wake names what explain.cjs says lifts an E8 there. explain.cjs requires this file, so it is loaded here, not above.
const doneLift = (r, step) => { if (!r || r.state !== 'done') return {}; const h = { kind: 'E8', step, state: 'done', merged: !!r.integration && r.integration.state === 'merged', refuted: !!r.review && r.review.state === 'refuted' && r.review.rounds_left !== 0, fixable: !!r.review && r.review.state === 'refuted' && (r.review.fix_hard_cap_left == null || r.review.fix_hard_cap_left > 0), via: null }; const EX = require('./explain.cjs'); return EX.liftsOf(h) ? { lift: EX.phrase(h) } : {}; };
// A left-out clause `N/M reason (task_list): id, id`: the ids (a reviewer's own keys among them) go between quotes, the count, the reason and the pointer stay belay's.
const quoteIds = (t) => { const m = /^(.*?\(task_list\))(?:: (.*))?$/s.exec(t); return m ? (m[2] ? `${m[1]}: "${m[2]}"` : t) : `"${t}"`; };
const clean = (s) => (reviewWake.clean(s || 'no reason', Infinity) || 'no reason').slice(0, 80); // text a step's failure carried (git, a hook, a check): data, through the shared cleaner
// A cause cut to `max` bytes keeping its code and its end (`E_GIT: the integration worktree ... [cut] ... Filename too long`); progress lines are not text.
const endCut = (s, max) => require('./wake-fit.cjs').endCut(reviewWake.clean(require('../core/failing-check.cjs').cleanLines(String(s || 'no reason')).join(' '), Infinity), max, cut);

const wakeOf = (e) => ({ event: 'evaluated', worker_id: `policy:${e.exception}:${e.field}:${e.task_id}`, turn: 0, seq: e.seq, task_id: e.task_id, exception: e.exception, trigger: `${e.trigger.table}:${e.trigger.id}:${e.trigger.seq}`, field: e.field, key: e.key, text: textOf(e) });

// The tasks whose versions the lifts and the fix order need: every planned work task, the fixes that repair it and the tasks that take its plan
// (its reviews), and a review over several tasks that judged planned work: it takes no plan, but its verdict is the fact of an exception on each of them.
// Exact and bounded by the run's plans, not by the store's size.
function familyIds(runId, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const mine = tasks.filter((t) => t.run_id === runId);
  const roots = new Set(mine.filter((t) => !t.repairs && parse(t.policy)).map((t) => t.id));
  const judgesPlanned = (t) => isVerdictTask(t) && Array.isArray(t.depends_on) && t.depends_on.some((d) => byId.has(d) && policyOf(byId.get(d), byId));
  return mine.filter((t) => roots.has(t.id) || roots.has(rootOf(t, byId).id) || policyOf(t, byId) || judgesPlanned(t)).map((t) => t.id);
}
// -> { revisions, failed }: the versions of those tasks (policy.revisions, read to the end however long the history: policy-revisions-read.cjs). `revisions`
// is undefined when the core has no such read, there is nothing to read, or the read failed (then `failed` says why, so a reader can say so).
async function readRevisionsStatus(policy, runId, tasks) {
  if (!policy || typeof policy.revisions !== 'function') return { revisions: undefined, failed: null };
  return require('./policy-revisions-read.cjs').readRevisionsTo((a) => policy.revisions(a), familyIds(runId, tasks), REVISION_IDS);
}
async function readRevisions(policy, runId, tasks) { return (await readRevisionsStatus(policy, runId, tasks)).revisions; }

// The watcher both wake paths hold lives in policy-watcher.cjs.
const createPolicyWatcher = (opts) => require('./policy-watcher.cjs').createPolicyWatcher(opts);

// Landed: merged, and the integration's checks did not fail. The executor's build gate, the stalled wake and the E1 build raise all read this one test.
const mergedOk = (d) => !!(d.integration && d.integration.state === 'merged') && d.integration.passed !== false && d.integration.checks_passed !== false && !(d.integration.checks_unfinished && d.integration.checks_unfinished.length); // the core's per-task fact (integration-state.cjs), which already counts a work landed through its fix

// Whether the integration that landed `t` ended well as a whole, by the done wake's own rule (done-wake.cjs): the task's fact says nothing of a merge that failed after the task was in, or of a check that names only another task.
const rowOk = (t, ints) => { const i = (ints || []).find((o) => o.id === t.integration.id); return !i || (['merged', 'evaluated'].includes(i.state) && i.passed !== false && !require('../core/integration-checks.cjs').unfinishedOf(i.checks).length); };
// The whole of a done work has landed: its merge ended well and is no older than its evaluation (a merge forced before it was done may lack what was judged), and every fix of it that is not cancelled is done and landed too (a fix with no branch of its own is on no merge, so nothing says its change landed).
const landedWhole = (x, tasks, byId, ints) => mergedOk(x) && rowOk(x, ints) && !(Number(x.integration.at) < Number(x.results.evaluated_at))
  && tasks.every((t) => !t.repairs || t.state === 'cancelled' || rootOf(t, byId).id !== x.id || (t.state === 'done' && mergedOk(t) && rowOk(t, ints)));

// An E1 on finished work (done or cancelled) for a step the work does not need (not a review or an integrate): judged and merged by its own steps. The done wake and the stall check both read it here; given `tasks`, every task the halt covers must be finished too (an open fix of the work keeps it a halt).
const finishedE1 = (e, t, tasks) => e.exception === 'E1' && !['review', 'integrate'].includes(e.field) && !!t && (t.state === 'done' || t.state === 'cancelled')
  && (!tasks || [...haltScope(e.task_id, tasks)].every((id) => { const u = tasks.find((x) => x.id === id); return !u || u.state === 'done' || u.state === 'cancelled'; }));

module.exports = { finishedE1, readRevisionsStatus, mergedOk, unplannedEscalation, escalationFact, fixRoundsLeft, derive, readRevisions, familyIds, exceptionOf, policyOf, rootOf, haltScope, haltedIds, textOf, wakeOf, doneLift, createPolicyWatcher, HALTING, WAKE_TEXT_MAX, AMEND_LIFTS };
