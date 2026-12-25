'use strict';
// build-gate.cjs — the gates of the plan executor's build and integrate steps, as one function each that answers "what holds this task",
// in plain words. policy-exec.cjs `due` takes a step exactly when the function answers null; gate-facts.cjs (task_list, `belay tasks`,
// the "belay" line) prints the answer when it is not. One definition, so what a reader is told and what the executor does cannot differ.
// Pure: rows in, an answer out. An answer: { code, text, task?, integration?, failing? }; null means the gate is open.

const PW = require('./policy-wakes.cjs');
const FC = require('../core/failing-check.cjs');
const RD = require('../core/review-deps.cjs');

const arr = (v) => (Array.isArray(v) ? v : []);
// The plan's own trigger: belay's evaluation of a hand-back (`trigger: 'release'`), or a `done` whose evaluation is at or after the task's latest hand-back (the
// orchestrator's own task_evaluate of a released task) with no live lease held. A done with no hand-back before its evaluation is not the plan's.
const byHand = (t) => require('../core/review-verdicts.cjs').byHand(t); // a mixed review the orchestrator evaluated by hand
const isRelease = (t) => !!(t && t.results && (t.results.trigger === 'release' || byHand(t) || (t.state === 'done' && !(t.lease && !t.lease.released_at && t.holder_pid_alive !== false) && t.handoff && Number(t.results.evaluated_at) >= Number(t.handoff.at))));
const keyOf = (step, t) => `${step}|${t.table}|${t.id}|${t.seq}`; // a step and its trigger: one claim per key

// A repair of the head: its tree was cut from the run's integration branch by name (a sha is not recognised), and it either depends on nothing, or on merged work that
// includes the red work (the work the newest red integration blames: `red.root`, else the newest red merge whoever made it, `RF.blamedOf`; every dependency merged). An
// ordinary dependent that does not name the red work still waits for a green head.
function repairsHeadOf({ runId, byId, rf, red, RF }) {
  return (t) => {
    if (!t.worktree || ![`belay/integrate/${runId}`, `refs/heads/belay/integrate/${runId}`].includes(t.worktree.base_ref)) return false;
    const deps = arr(t.depends_on);
    if (!deps.length) return true;
    const redWork = red ? red.root : (rf ? RF.blamedOf(rf) : null);
    return !!redWork && deps.includes(redWork) && deps.every((d) => isMerged(byId.get(d) || {}));
  };
}

// The claims that stop a step being taken again: every step row but a skip the claim reopens (E_PAUSED, E_NOT_NOW), by key. The executor's pass and the
// readers filter by this map, so a step that already ended (an exception that halts nothing, a skip for E9) is not offered again by either.
function claimedMap(steps) {
  const m = new Map();
  for (const s of arr(steps)) if (!(s.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(s.error || ''))) m.set(keyOf(s.step, { table: s.trigger_table, id: s.trigger_id, seq: Number(s.trigger_seq) || 0 }), s);
  return m;
}

// Why a due candidate ({ step, trigger }) is not taken though its gates are open: a claim for its key already ended. null when none holds it.
// `x`: the task, when the caller has it. On done work the core refuses an assign and a cancel, and a plan amend does not retake a merge step (its claim is keyed by the
// review or integration row), so the words there name what does move it: for a merge that ended in a conflict the conflict fix, else a merge by hand or a new review.
function claimBlock(c, claimed, x = null) {
  const s = claimed.get(keyOf(c.step, c.trigger));
  if (!s) return null;
  const why = String(s.error || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const tried = `the plan already tried to ${c.step} this and the step ended ${s.outcome}${why ? `: ${why.length > 140 ? `${why.slice(0, 40)}...${why.slice(-95)}` : why}` : ''}`;
  if (x && x.state === 'done' && s.outcome !== 'started') {
    const way = x.integration && x.integration.state === 'conflict'
      ? `its merge ended in a conflict and no step fixes that now: task_create a fix with repairs and tree_of this task, task_assign it (it merges the run's branch in that tree and resolves), then integrate this task`
      : 'integrate it yourself, or make a new review of it: when that holds, the plan merges it';
    return { code: 'step_claimed', step: c.step, text: `${tried}; the step is not taken again and a plan amend does not retake it: ${way}` };
  }
  return { code: 'step_claimed', step: c.step, text: `${tried}; nothing retakes it until the task changes: assign it to a worker, amend it, or cancel it` };
}
const isMerged = (t) => !!(t && t.integration && t.integration.state === 'merged');
const names = (i) => arr(i && i.checks_failing).slice(0, 3).join('; ');

// Why one dependency `id` of a task is not ready (done and, when its plan merges it, merged with its checks passing), or null when it is.
// A review holds and is never merged itself: what is merged is the work it judged, so that is what a dependent waits for (core/review-deps.cjs).
// `ctx`: { byId, ints } (ints: integration id -> the integration row, for the failing command and its output).
function depBlock(id, ctx) {
  const u = ctx.byId.get(id);
  if (!u) return { code: 'dep_missing', task: id, text: `task ${id} it depends on was not found` };
  if (u.state === 'cancelled') return { code: 'dep_cancelled', task: id, text: `task ${id} it depends on was cancelled, so it never becomes done: cancel this task and create it again without ${id}` };
  if (RD.isReview(u)) {
    const get = (i) => ctx.byId.get(i);
    if (u.state === 'done') { for (const w of RD.worksOf(u, get)) { const b = depBlock(w, ctx); if (b) return b; } return null; }
    const no = RD.refusedText(u, get);
    if (no) return { code: 'dep_not_done', task: id, text: `waiting for review ${id} to hold: ${no.text}` };
  }
  if (u.state !== 'done') return { code: 'dep_not_done', task: id, text: `waiting for task ${id} to be done (it is ${u.state})` };
  if (!(PW.policyOf(u, ctx.byId) || {}).integrate || PW.mergedOk(u)) return null;
  const i = u.integration;
  if (isMerged(u)) { // merged, with a check failing on the merged head, or one that did not finish there (the end of the run or the call's budget cut it)
    const open = arr(i.checks_unfinished);
    if (open.length && i.passed !== false && i.checks_passed !== false) return { code: 'dep_checks_unfinished', task: id, integration: i.id || null, text: `task ${id} is merged but its checks did not finish on the merged head (${open.slice(0, 3).join('; ')}); this task builds when they have run again and passed` };
    const row = ctx.ints && i.id ? ctx.ints.get(i.id) : null;
    const failing = row ? FC.failingOf(arr(row.checks).filter((c) => !arr(c.task_ids).length || c.task_ids.includes(id))) : []; // this task's own checks and the call's, not another task's in the same unit
    const what = failing.length ? failing.map((f) => FC.oneLine(f, 120)).join('; ') : names(i) || 'a check';
    return { code: 'dep_checks_failed', task: id, integration: i.id || null, failing, text: `task ${id} is merged but its checks failed on the merged head (${what}); the failure must be repaired before this task builds` };
  }
  const st = i && i.state;
  if (st === 'merging') return { code: 'dep_merging', task: id, text: `task ${id} is merging now; this task builds when its merge lands with passing checks` };
  if (st === 'conflict' || st === 'failed' || st === 'abandoned') return { code: 'dep_merge_stopped', task: id, text: `task ${id}'s last merge ended ${st}; this task builds when task ${id} is merged with passing checks` };
  return { code: 'dep_not_merged', task: id, text: `waiting for task ${id} to merge (it is done and not on the run's branch yet)` };
}

// The build step's gate for a work task. `plan`: the task's plan or null. `ctx.built`: a Map or Set of the ids a build step already took.
// Null when the executor may build it now (a free slot is a further condition, the caller's).
function buildBlock(x, plan, ctx) {
  if (x.repairs) return plan && plan.fix === 'builder' ? { code: 'fix_task', text: 'a fix task: the step that made it assigns its builder' } : { code: 'fix_task', text: 'a fix task, and its plan has no fix step: the orchestrator assigns it (task_assign)' };
  if (x.follows_up && x.worktree && x.worktree.inherited_from != null) return { code: 'follow_up_task', text: "a follow-up in its work's own tree: the step that made it gives it to the work's builder" };
  if (!plan) return { code: 'no_plan', text: 'carries no plan: the orchestrator assigns it (task_assign)' };
  if (!plan.build) return { code: 'no_build_step', text: 'its plan has no build step: the orchestrator assigns it (task_assign)' };
  if (x.state !== 'open') return { code: 'not_open', text: `is ${x.state}, not open` };
  if (x.lease) return { code: 'leased', text: 'a worker holds its lease' };
  if (ctx.built.has(x.id)) {
    const o = typeof ctx.built.get === 'function' ? ctx.built.get(x.id) : null;
    // The readers set `ctx.running` (the run is known live: adapter running, not paused, not ended), `ctx.paused` and `ctx.ended`. A step whose claim is `started` is at work only in a live run.
    // Whether the plan will still do something for the task (restart a dead builder: policy-relaunch.cjs due() reads the worker rows and the operator's kill mark) is not known to a reader
    // that reads neither, so the line gives the fact alone and promises nothing about the plan and names no call; the stall wake and the death wake tell the orchestrator what to do.
    if (o === 'started' && ctx.running === true) return { code: 'build_in_flight', text: 'a build step is giving it to its builder now' };
    const what = `a build step ${o === 'started' ? 'started on it' : `took it${o ? ` (${o})` : ''}`} and no worker holds it now`;
    if (ctx.ended) return { code: 'build_taken', text: `${what}; the run has ended, so no step runs` };
    if (ctx.paused) return { code: 'build_taken', text: `${what}; the run is paused, so no step runs until it resumes` };
    return { code: 'build_taken', text: what };
  }
  for (const d of arr(x.depends_on)) { const b = depBlock(d, ctx); if (b && !(ctx.repairsHead && ctx.repairsHead(x))) return b; }
  return null;
}

// The words for a work held back by a list: who still owes a review (a review by anyone else holds on top and fills no place), so the remedy is one that works.
function shortText(s) {
  const by = s.missing.length ? s.missing.join(', ') : 'the reviewer its plan spawns';
  const owed = s.kind === 'raisers' ? `this follow-up is owed ${s.need} reviews, by ${s.who.join(', ')},` : `its plan lists ${s.need} reviewers`;
  return `${owed} and only ${s.have} different ${s.have === 1 ? 'reviewer holds' : 'reviewers hold'} it: it still needs a review by ${by} (one by anyone else fills no place), or amend the plan's review list`;
}

// A done fix of work that is already on the branch, that the review now deciding the work held (the review judged it), and that is not on the branch:
// the work is not merged while it is, so the integrate step merges the work and the fix and re-runs the merged head's checks. Not a merge-side fix
// (`mf`, retried on its own) and not a follow-up. `unmergedFixesOf` is every such fix (the retry's unit is the work and these, never a fix no review holds);
// `unmergedFixOf` is the first, or null when there is none.
function unmergedFixesOf(x, ctx, mf) {
  if (!x.review || x.review.state !== 'holds') return [];
  const R = ctx.byId.get(x.review.review_id);
  if (!R) return [];
  // The fix was judged by the deciding review, or is held by another review of this run (a later review of the work alone decides the work but does not list the fix).
  const RV = require('../core/review-verdicts.cjs'), RS = require('../core/review-state.cjs');
  const heldBy = (f) => arr(R.depends_on).includes(f.id) || [...ctx.byId.values()].some((r) => RS.isReview(r) && r.run_id === ctx.runId && r.state !== 'cancelled' && arr(r.depends_on).includes(f.id) && RS.verdictOf(RV.viewFor(r, f.id, ctx.byId)) === 'holds');
  const out = [];
  for (const t of ctx.byId.values()) {
    if (t.repairs && !t.follows_up && t.state === 'done' && t.run_id === ctx.runId && t.integration && !isMerged(t) && t !== mf && !(mf && mf.id === t.id) && PW.rootOf(t, ctx.byId).id === x.id && heldBy(t)) out.push(t);
  }
  return out;
}
const unmergedFixOf = (x, ctx, mf) => unmergedFixesOf(x, ctx, mf)[0] || null;

// The integrate step's gate for a done work task whose plan merges on a hold. `ctx`: { byId, ints, rf, mf (the merge-side fix done for it),
// merging (an integration of the run is merging), red ({ integration, root } or null), RF (policy-rounds) }. Null when the executor may
// merge it now. A task already on the branch with no merge fix pending is `merged`, which is no hold.
function mergeBlock(x, ctx) {
  const { rf, mf, merging, red, RF } = ctx;
  if (rf && RF.commitHeld(x, rf)) return { code: 'no_commit', text: `no commit to merge (${RF.noCommit(x) || 'nothing committed'}); its builder is asked to commit` };
  if (!x.review) return { code: 'awaiting_review', text: 'waiting for its review' };
  const missing = x.review.panel && x.review.panel.pending ? `; waiting for review ${x.review.panel.pending.join(', ')}, which ${x.review.panel.pending.length === 1 ? 'has' : 'have'} not answered` : x.review.unreviewed_fix ? `; fix ${x.review.unreviewed_fix} has no review: review it (a review that depends_on the fix), or merge by hand` : ''; // a work with several reviews holds when every one holds; a fix made by hand is covered by no review yet
  if (x.review.state !== 'holds') return { code: 'review_not_holding', text: `${x.review.state === 'refuted' ? 'its review refuted it: its builder fixes it first' : `its review is ${x.review.state}`}${missing}` };
  if (isMerged(x) && !(mf && !isMerged(mf)) && !unmergedFixOf(x, ctx, mf)) return { code: 'merged', text: 'merged' };
  const hf = rf ? RF.heldFixOf(x, rf, (t) => PW.policyOf(t, ctx.byId)) : null; // a fix left uncommitted would be refused by the merge: its builder commits it first
  if (hf) return { code: 'no_commit', task: hf.id, text: `fix ${hf.id} was handed back with ${RF.noCommit(hf)}; its builder is asked to commit` };
  const short = require('./review-panel.cjs').shortOf(x, PW.policyOf(x, ctx.byId), ctx.byId, PW); // a plan that lists reviewers: never fewer holding reviews by different workers than it lists, whatever the claims say
  if (short) return { code: 'reviews_short', text: shortText(short) };
  const R = ctx.byId.get(x.review.review_id);
  if (!(R && R.run_id === ctx.runId && isRelease(R))) return { code: 'review_row', text: 'the review row that holds it is not a released review of this run, so the plan does not merge it' };
  if (merging) return { code: 'merge_busy', text: `another merge into the run's branch is in progress (integration ${merging.id || '?'}: its row says merging and its owner pid was alive when last read; a reused pid is not ruled out by a reader); one merge at a time` };
  if (red && red.root !== x.id && !(ctx.repairsHead && ctx.repairsHead(x))) return { code: 'branch_red', integration: red.integration.id, failing: FC.failingOf(red.integration.checks), text: `the run's branch is red (integration ${red.integration.id}: checks failed); no other merge goes in until the repair for task ${red.root} lands` };
  for (const d of arr(x.depends_on)) {
    const u = ctx.byId.get(d);
    if (!(u && u.state === 'done' && (u.integration == null || isMerged(u)))) return { code: 'dep_not_landed', task: d, text: `task ${d} it depends on is not on the run's branch yet` };
  }
  return null;
}

// Done work its review refuted, not halted: is a fix coming? `c`: { tasks, byId, runId, dueNow (policy-exec.cjs due), claimed (claimedMap), steps, halted, plan }.
// A fix that is open with no worker and that no step assigns (fixTaskBlock) is named with the act that assigns it. Null while one is
// (a fix that answers the review exists, a hand-made repair is at work, or the plan's fix step is due and unclaimed): mergeBlock's words stand. Otherwise the line
// says that none is, why, and the act that makes one: a fix step whose claim ended is never taken again (a plan amend lifts its halt and retakes nothing).
function refutedBlock(x, c) {
  if (!x.review || x.review.state !== 'refuted') return null;
  const fixes = c.tasks.filter((t) => t.repairs && !t.follows_up && t.run_id === c.runId && t.state !== 'cancelled' && PW.rootOf(t, c.byId).id === x.id);
  const idle = fixes.find((t) => t.state === 'open' && !t.lease && !stepAssigns(t, c));
  if (idle) return { code: 'review_not_holding', text: `its review refuted it and fix ${idle.id} is open with no worker and no step assigns it: task_assign it` };
  if (fixes.some((t) => (Array.isArray(t.answers) && t.answers.includes(x.review.review_id)) || t.state !== 'done')) return null;
  const cand = c.dueNow.find((d) => d.step === 'fix' && d.task_id === x.id);
  if (cand && !c.claimed.has(keyOf(cand.step, cand.trigger))) return null;
  // A declared hard cap that is spent: the core refuses every fix task for the work, whoever makes it, so no act in the run makes one.
  if (x.review.fix_hard_cap_left != null && x.review.fix_hard_cap_left <= 0) return { code: 'review_not_holding', text: `its review refuted it and no fix is coming: this run's fix_hard_cap (${x.review.fix_hard_cap}) is spent, so the core refuses any fix task for it (fix_from_review and task_create with repairs alike); nothing in this run fixes it: put the question to the user` };
  const why = cand ? "the plan's fix step for this review already ended and is not taken again" : !(c.plan && c.plan.fix === 'builder') ? 'its plan has no fix step' : 'the plan has no fix round left for it';
  return { code: 'review_not_holding', text: `its review refuted it and no fix is coming (${why}): fix_from_review with a live worker_id makes one and assigns it` };
}

// An open fix nobody holds: does a step assign it? `c`: { byId, dueNow, claimed, steps, halted }. A step does while one that made it is still `started`, or while the
// plan's fix step for its work (which picks up a fix the orchestrator made without a worker) or a relaunch of it is due, unclaimed and not halted. Otherwise
// nothing does (the fix step's claim ended, the plan has none, or the work is halted) and the line names the act that does.
function stepAssigns(x, c) {
  const root = PW.rootOf(x, c.byId).id;
  const free = (d) => !c.claimed.has(keyOf(d.step, d.trigger)) && !c.halted.has(d.task_id);
  return arr(c.steps).some((s) => s.outcome === 'started' && (s.task_id === x.id || s.task_id === root))
    || c.dueNow.some((d) => (d.task_id === x.id || (d.step === 'fix' && d.task_id === root)) && free(d));
}
function fixTaskBlock(x, c) {
  return stepAssigns(x, c) ? { code: 'fix_task', text: 'a fix task: the step that made it, or the plan\'s fix step, assigns its builder' }
    : { code: 'fix_task', text: 'a fix task no step assigns (the plan\'s fix step for it ended or is halted, or the plan has none): the orchestrator assigns it (task_assign)' };
}

// The latest row of every step by key, a reopened skip included: what the plan last did with a step it is waiting to retake.
function latestMap(steps) {
  const m = new Map();
  for (const s of arr(steps)) m.set(keyOf(s.step, { table: s.trigger_table, id: s.trigger_id, seq: Number(s.trigger_seq) || 0 }), s);
  return m;
}

module.exports = { isRelease, buildBlock, mergeBlock, refutedBlock, fixTaskBlock, unmergedFixOf, unmergedFixesOf, depBlock, claimedMap, claimBlock, keyOf, repairsHeadOf, latestMap };
