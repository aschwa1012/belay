'use strict';
// handback-owned.cjs — whether the assignment a hand-back ends was the orchestrator's own, read from store rows only. Under a plan a hand-back is
// routine (release-eval.cjs enrichWakes takes its turn end), and rightly so when the plan assigned the work. A task the orchestrator assigned by
// hand, a fix whose plan step was refused included, inherits its work's plan, yet nobody but the orchestrator is waiting for it: it wakes with its
// evaluation, as a hand-back in a run with no plan does (ADR 0074 amendment 3, as extended by the stall-wake record's amendment).
// The facts: the lease the worker handed back (the task view's `lease`, or `last_lease` once released) and the policy step log. A lease a plan step
// took is named by a step finished `done`: its row_ref is that lease (a build, a relaunch), or the task itself (a fix or a re-assign) with the
// lease granted inside the step's own claim-to-finish window. A step finished `superseded` names the orchestrator's lease: it acted first.
// Only a fix (`repairs`) is read so: a root work the orchestrator assigns by hand, and a review it hands to a judge, are what the plan waits on (its review
// step, its integrate step), so their hand-backs stay routine; a fix is made and assigned by the plan's own step, and one the orchestrator took over is one
// the plan is no longer carrying. Nothing here reads a worker's words. No lease in the view, no step log read yet, or a lease handed back by another worker: not owned, so the hand-back
// stays routine as before.

function ownedHand(t, steps) {
  if (!t || !t.repairs) return false;
  const l = t.lease || t.last_lease;
  if (!l || !l.id || !Array.isArray(steps)) return false;
  if (t.handoff && t.handoff.by && l.holder && l.holder !== t.handoff.by) return false;
  const granted = Number(l.granted_at);
  for (const s of steps) {
    if (s.outcome !== 'done' || !s.row_ref) continue;
    if (s.row_ref === `lease:${l.id}`) return false;
    if (s.row_ref !== `task:${t.id}`) continue;
    if (!Number.isFinite(granted)) return false;
    const from = Number(s.at), to = s.finished_at == null ? Infinity : Number(s.finished_at);
    if ((!Number.isFinite(from) || from <= granted) && granted <= to) return false;
  }
  return true;
}

// The hand-backs this poll watches (a turn end of the worker that handed back, or one already awaiting its evaluation) that are the orchestrator's own:
// -> a Set of `<task id>:<handoff.at>`. The step log is read when a candidate (a planned fix with a lease and a hand-back) has no verdict yet, through the
// run's own paged reader (step-log.cjs) kept on `seen`, so a step that finished since the last poll is seen: a stale log would call a plan's assignment the
// orchestrator's. A log that cannot be read says nothing, and the hand-back stays routine.
async function ownedSet({ core, tasks, runId, events, seen, polOf }) {
  const key = (t) => `${t.id}:${t.handoff && t.handoff.at}`;
  const verdicts = seen.ownedBy || (seen.ownedBy = new Map());
  const watched = (t) => (seen.pending && seen.pending.has(t.id)) || events.some((e) => e.event === 'turn_end' && e.worker_id === t.handoff.by);
  const need = tasks.filter((t) => t.run_id === runId && t.repairs && t.handoff && (t.lease || t.last_lease) && !verdicts.has(key(t)) && watched(t) && polOf(t));
  if (need.length && core && core.policy && typeof core.policy.list === 'function') {
    try {
      const log = seen.stepLog || (seen.stepLog = require('./step-log.cjs').createStepLog((a) => core.policy.list(a)));
      const steps = await log.read();
      for (const t of need) verdicts.set(key(t), ownedHand(t, steps));
    } catch { /* unread: not owned */ }
  }
  return new Set(tasks.filter((t) => t.handoff && verdicts.get(key(t)) === true).map(key));
}

module.exports = { ownedHand, ownedSet };
