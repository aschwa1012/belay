'use strict';
// policy-carried.cjs — the one reading of "the plan is carrying this task", used by the hand-back stalled wake (stall-wake.cjs untaken). A
// planned open task is stalled only when due() lists nothing for it, no step is in flight on it or on its tree, it is not blocked by a
// dependency still on its way (a done dependency its plan has to merge, a merge in flight, a review whose evaluation has not landed), and it
// is not halted. due() is the executor's own gate, called here as it is, so the wake and the executor cannot disagree. The idle close does not
// use it: it names every open task, because it is the net under this predicate and under the executor.

const { due, mergedOk } = require('./policy-exec.cjs');
const RF = require('./policy-rounds.cjs');
const PW = require('./policy-wakes.cjs');
const RD = require('../core/review-deps.cjs');
const ROUNDS = new Set([...RF.ROUND_STEPS, ...RF.MERGE_FIX_STEPS, ...RF.RERUN_STEPS, 'reask']); // the steps of a fix round

// A released review whose evaluation has not landed (its hand-back is newer than its evaluation) is not yet settled: the plan is still about to act on it.
const evalPending = (t) => !!(t.handoff && !t.handoff.stood_down && t.handoff.at != null && !(t.results && Number(t.results.evaluated_at) >= Number(t.handoff.at)));
const mine = (tasks, runId) => tasks.filter((t) => t.run_id === runId);
const openOf = (tasks, runId) => mine(tasks, runId).filter((t) => t.state === 'open');
// A dependency is ready when it is done and, if its plan merges it and the plan is still at work on it (`carried`: a step due or in flight on
// it, or a task not yet terminal rooted at it, its review or a fix round), merged. This differs from the plan's build gate (policy-exec.cjs due,
// depReady) on purpose: a done, unmerged dependency nothing of the plan will move (an integrate on_hold with no review to lead to it) is ready
// by done, as the core's assign reads it, because only the orchestrator can move it. A done review stands for the works it judged (core/review-deps.cjs), as in the build gate.
const depReady = (u, byId, carried) => !!u && u.state === 'done' && (RD.isReview(u) ? RD.worksOf(u, (i) => byId.get(i)).every((w) => depReady(byId.get(w), byId, carried)) : !carried.has(u.id) || !(PW.policyOf(u, byId) || {}).integrate || mergedOk(u));
const ready = (t, byId, carried = new Set()) => (Array.isArray(t.depends_on) ? t.depends_on : []).every((d) => depReady(byId.get(d), byId, carried));

// The open, ready tasks of the run that no policy step names: neither due nor claimed and still in flight, and not halted.
// `carried`: the tasks a due or in-flight step names (they are not named) and, for the ready check only, the work a review or fix not yet
// terminal (done, cancelled or released) is rooted at (PW.rootOf; a review by the work it depends on): the review step ends when it hands the review over, and a fix
// round has no step in flight between its steps, yet the plan is still carrying the work to its merge.
// `executable` (the time-based stall check, stall-quiet.cjs): the steps due are only those the executor would take, as it filters them (policy-exec.cjs): a step whose
// (step, trigger) already has a claim that ended, an exception that halts nothing included, is not offered again, and a halted task takes none.
function carriage(snap, { executable = false } = {}) {
  const { runId } = snap;
  const tasks = snap.tasks || [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const named = new Set(PW.haltedIds(PW.derive({ ...snap, failures: snap.failures || [] }), tasks)); // a halted task's exception wake has gone: it is not "no policy step due"
  // The steps go to due() so a task a step already took (a build whose builder then died) is not counted as carried: it is the orchestrator's.
  const carried = new Set();
  const halted = new Set(named);
  // An integration merging holds every other integrate back in due(); the plan still carries those, so they are listed with the gate off. A stale one (its owner is gone) is no merge in flight and does not gate the integrate either (policy-exec.cjs due()).
  let firstDue = due({ runId, tasks, integrations: (snap.integrations || []).filter((i) => i.state !== 'merging' || i.stale), steps: snap.steps || [], rounds: snap.rounds, failures: snap.failures, roundSteps: snap.roundSteps, workers: snap.workers, life: snap.life, isKilled: snap.isKilled });
  if (executable) { const BG = require('./build-gate.cjs'), claimed = BG.claimedMap(snap.steps); firstDue = firstDue.filter((c) => !claimed.has(BG.keyOf(c.step, c.trigger)) && !halted.has(c.task_id)); }
  for (const c of firstDue) { carried.add(c.task_id); for (const id of c.task_ids || []) carried.add(id); }
  // A red branch (policy-rounds.cjs redOf) withholds every other integrate in due(), and a work awaiting its commit fix withholds its own. While a round is
  // at work on the holding root (a round step due or in flight on it, or a fix task of its tree not yet terminal) the plan carries those integrates, so
  // what depends on them is not free: asked again with no rounds, due() lists what it withholds. At the fix cap, or once the fix is cancelled, no round
  // is at work on the root, the hold carries nothing, and what waits behind it is named. A round at work on another task's tree silences nothing here.
  let redHead = null;
  if (snap.rounds) {
    const rf = RF.ctxOf({ runId, now: snap.now, tasks, steps: snap.roundSteps || snap.steps, failures: snap.failures, caps: snap.rounds.caps, integrations: snap.integrations });
    const planFor = (t) => { const plan = PW.policyOf(t, byId); return plan ? { plan, rev: null } : null; };
    const red = RF.redOf(rf, planFor);
    redHead = red;
    const held = [];
    if (red) held.push({ root: red.root, all: true });
    for (const x of mine(tasks, runId)) if (RF.commitHeld(x, rf, x.repairs ? PW.policyOf(x, byId) : null)) held.push({ root: PW.rootOf(x, byId).id, all: false });
    if (held.length) {
      const rootId = (id) => (byId.get(id) ? PW.rootOf(byId.get(id), byId).id : id);
      const live = [...(snap.steps || []).filter((st) => st.run_id === runId && st.outcome === 'started' && ROUNDS.has(st.step)).map((st) => rootId(st.task_id)),
        ...firstDue.filter((c) => ROUNDS.has(c.step)).map((c) => rootId(c.task_id)),
        ...mine(tasks, runId).filter((t) => t.repairs && !['done', 'cancelled', 'released'].includes(t.state)).map((t) => PW.rootOf(t, byId).id)];
      const atWork = new Set(live);
      const ints = due({ runId, tasks, integrations: (snap.integrations || []).filter((i) => i.state !== 'merging' || i.stale), steps: snap.steps || [] }).filter((c) => c.step === 'integrate');
      for (const h of held) if (atWork.has(h.root)) for (const c of ints) if (h.all || c.task_id === h.root) { carried.add(c.task_id); for (const id of c.task_ids || []) carried.add(id); }
    }
  }
  for (const s of snap.steps || []) if (s.run_id === runId && s.outcome === 'started' && s.task_id) carried.add(s.task_id);
  for (const id of carried) named.add(id);
  for (const id of require('./review-wait.cjs').queuedIds(firstDue, tasks, null, snap.steps)) named.add(id); // a review queued behind a busy reviewer is a wait on it, not a task nobody is assigned (review-wait.cjs)
  const stepRoots = new Set(); // a step in flight owns every row of its work's tree, such as the review it has just written and not yet assigned
  for (const s of snap.steps || []) if (s.run_id === runId && s.outcome === 'started' && byId.get(s.task_id)) stepRoots.add(PW.rootOf(byId.get(s.task_id), byId).id);
  // A follow-up row is written by the plan's follow_up step and assigned a moment later by the same step: while that step is in flight or due on the work the
  // follow-up follows, the plan is carrying it (rootOf follows `repairs` only, so the step on the work does not cover a row that follows it).
  const followRoots = new Set();
  for (const s of snap.steps || []) if (s.run_id === runId && s.outcome === 'started' && s.step === 'follow_up' && byId.get(s.task_id)) followRoots.add(PW.rootOf(byId.get(s.task_id), byId).id);
  for (const c of firstDue) if (c.step === 'follow_up' && byId.get(c.task_id)) followRoots.add(PW.rootOf(byId.get(c.task_id), byId).id);
  const followed = (t) => { const f = t.follows_up; const j = f && byId.get(f.task_id); return j ? PW.rootOf(j, byId).id : (f && f.root) || null; };
  const atWork = new Set(carried);
  for (const t of mine(tasks, runId)) {
    if (t.state === 'done' || t.state === 'cancelled' || (t.state === 'released' && !evalPending(t))) continue; // released: a refuted review ends so, and one still owed its fix is carried through due()
    atWork.add(PW.rootOf(t, byId).id);
    if (t.acceptance && t.acceptance.verdict === true) for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) if (byId.get(d)) atWork.add(PW.rootOf(byId.get(d), byId).id);
  }
  const inStep = (t) => stepRoots.has(PW.rootOf(t, byId).id) || (!!t.follows_up && followRoots.has(followed(t))) || (!!t.acceptance && t.acceptance.verdict === true && (Array.isArray(t.depends_on) ? t.depends_on : []).some((d) => byId.get(d) && stepRoots.has(PW.rootOf(byId.get(d), byId).id)));
  return { runId, tasks, byId, named, atWork, inStep, firstDue, halted, red: redHead };
}

function untaken(snap) {
  const { runId, tasks, byId, named, atWork, inStep } = carriage(snap);
  return openOf(tasks, runId).filter((t) => PW.policyOf(t, byId) && !inStep(t) && ready(t, byId, atWork) && !named.has(t.id)).map((t) => t.id).sort();
}

module.exports = { untaken, carriage, evalPending, mine, openOf, ready };
