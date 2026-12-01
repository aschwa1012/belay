'use strict';
// policy-retire.cjs — the close of a plan-spawned worker once the work it was spawned for is finished (moved out of policy-exec.cjs, which is at its line budget).

const PW = require('./policy-wakes.cjs');
const { holdsLease } = require('./lease-reads.cjs');
const FUP = require('./policy-follow-up.cjs');
const RS = require('../core/review-share.cjs');
const BS = require('../core/build-share.cjs');

const MR = require('./made-review.cjs');

const merged = (t) => !!(t.integration && t.integration.state === 'merged');
// A review the orchestrator made with a review step of its own: its spawned reviewer is needed until every work it covers is finished (re-reviews of a fix go to it).
const madeFinished = (r, rows, runId, halted) => { const byId = new Map(rows.map((t) => [t.id, t])); return MR.finished(r, byId, (w) => workFinished(w, PW.policyOf(w, byId) || {}, rows, runId, halted)); };
// The work a plan-spawned worker was spawned for needs it no more: cancelled, merged with no failed check (itself, or through a merged fix of it: the core's fact), or a plan that merges nothing whose review holds.
const finishedBy = (w, plan) => w.state === 'cancelled' || (merged(w) && w.integration.passed !== false && w.integration.checks_passed !== false && !(w.integration.checks_unfinished && w.integration.checks_unfinished.length)) || (!plan.integrate && w.state === 'done' && !!w.review && w.review.state === 'holds');
// With `rows` (the run's tasks) the work also has no follow-up in hand: the builder takes a follow-up in the work's tree and the reviewer that raised the findings re-checks it,
// so neither is closed between the work's merge and the follow-up's own merge (policy-follow-up.cjs pending); `halted`: the ids a task takes no step on, past which nothing is in hand.
const workFinished = (w, plan, rows = null, runId = null, halted = undefined) => MR.isMade(w) && rows ? madeFinished(w, rows, runId, halted) : finishedBy(w, plan) && (!rows || w.state === 'cancelled' || !FUP.pending(w, plan, rows, runId, (t, byId) => finishedBy(t, PW.policyOf(t, byId) || {}), halted));

// The workers the plans of the run's unfinished tasks name (build.worker, review.worker, and a spawn's worker_id), whether or not the task can be built yet: the
// orchestrator plans ahead and names a worker for a later task, and stopping it now would only cost a restart when that step is taken (policy-steps-run.cjs namedReady brings it back).
// A reviewer a review step spawned for a `share` label (`shareOf`: worker -> label) is named by every unfinished task whose plan carries the label: any of them can still reach review.
function namedByPlans(rows, runId, halted, shareOf = new Map(), buildShareOf = new Map()) {
  const byId = new Map(rows.map((t) => [t.id, t]));
  const out = new Set(), labels = new Set(), blabels = new Set();
  for (const t of rows) {
    if (t.run_id !== runId || t.state === 'cancelled') continue;
    const plan = PW.policyOf(t, byId);
    if (!plan || workFinished(t, plan, rows, runId, halted)) continue;
    for (const own of RS.labelsOfTask(t)) labels.add(own); // a work task's own labels: its review, fix and follow-up tasks inherit its plan and are not further tasks that can reach review
    const bl = BS.labelOfTask(t); if (bl) blabels.add(bl); // a builder a build step spawned for a label is named by every unfinished task on it: it goes only once every one is merged or cancelled
    for (const part of [plan.build, ...require('../core/review-entries.cjs').entries(plan.review)]) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.worker === 'string') out.add(part.worker);
      if (part.spawn && typeof part.spawn.worker_id === 'string') out.add(part.spawn.worker_id);
    }
  }
  for (const [wid, label] of shareOf) if (labels.has(label)) out.add(wid);
  for (const [wid, label] of buildShareOf) if (blabels.has(label)) out.add(wid);
  return out;
}

// `spawnedFor`: worker id -> the work task a step spawned it for; `retired`: the ids already closed (both the executor's); `read(fn, field, fallback)`: its core read.
function createRetire({ spawnedFor, shareOf = new Map(), buildShareOf = new Map(), retired, read, g, stopWorker, log, errText, runId, now = () => Date.now(), recordOf = null }) {
  const RE = () => require('./release-eval.cjs'); // loaded on the first stop only
  // A worker a step spawned is stopped (the manager's graceful stop, never a kill) once the work it was spawned for needs it no more: the work
  // is merged or cancelled, or its plan merges nothing and its review holds. Until then the builder takes the fixes and the reviewer the
  // re-reviews. A worker holding a lease on any unfinished task is left alone. Once per worker.
  // The pass's rows pick the candidates; a candidate is stopped only on rows read just now (the pass's rows are older than its steps' writes and the orchestrator's
  // hand assigns, and a worker handed a task since must not be stopped). The fresh read happens only when a candidate exists.
  async function retire(passTasks, queued = new Set(), halted = new Set()) {
    const pausedNow = async (id) => { try { return (((await g.worker.list({})) || {}).workers || []).some((w) => w.id === id && w.state === 'paused'); } catch (e) { log(`policy retire ${id}: could not read the worker rows, so it is not stopped this pass: ${errText(e)}`); return true; } }; // read when a worker is about to be stopped; a failed read means do not stop it now
    const candidates = (rows) => {
      const byId = new Map(rows.map((t) => [t.id, t]));
      const named = namedByPlans(rows, runId, halted, shareOf, buildShareOf);
      return [...spawnedFor].filter(([wid, taskId]) => {
        if (retired.has(wid) || queued.has(wid) || named.has(wid)) return false; // a worker a step due in this pass, or any unfinished task's plan, names is still wanted
        const w = byId.get(taskId);
        return !!w && workFinished(w, PW.policyOf(w, byId) || {}, rows, runId, halted);
      });
    };
    if (!candidates(passTasks).length) return;
    for (const [wid] of candidates(passTasks)) {
      let tasks; // read just before each stop: this pass's own steps and the orchestrator's hand assigns have written since the pass read
      try { tasks = await read(g.task.list, 'tasks', []); } catch (e) { log(`policy retire read: ${errText(e)}`); return; }
      if (!candidates(tasks).some(([id]) => id === wid)) continue;
      if (tasks.some((t) => holdsLease(t) && t.lease.holder === wid && t.state !== 'done' && t.state !== 'cancelled')) continue;
      if (tasks.some((t) => RE().awaitsEvaluation(t, runId, wid, now(), recordOf ? recordOf(wid) : null))) continue; // a hand-back no evaluation has read yet: a stop now makes the run manager skip it or cancel it, so the worker goes on a later pass, once the evaluation has ended (the same rule as the guard inside the stop)
      if (await pausedNow(wid)) continue; // a pause (the operator's, a run's or the orchestrator's) holds it: a stop would let a queued round revive it and lift the pause by another route; retried once it is resumed
      retired.add(wid);
      // the stop path refuses again, inside its own op, for a live lease (policy-wire.cjs): that refusal is not a retirement, and the next pass looks again
      try { await stopWorker(wid, { retire: true }); } catch (e) { if (e && e.code === 'E_BUSY') retired.delete(wid); log(`policy retire ${wid}: ${errText(e)}`); } // the stop is recorded on the worker row as stopped_by 'retire' (policy-wire.cjs), which a later round step reads
    }
  }
  return retire;
}

module.exports = { workFinished, createRetire };
