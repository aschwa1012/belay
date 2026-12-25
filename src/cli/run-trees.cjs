'use strict';
// run-trees.cjs — the run's close removes the task trees it can prove finished (ADR 0065). One core call after run.end and the
// run-end memory jobs: task.worktreeSweep, the operator's only. This module decides whether to make it (a fast close, Ctrl-C and a
// failed run.end skip it), names the workers the close could not prove ended so their trees stay, and shapes the receipt. It
// removes nothing itself and never changes the run's exit code.

const RI = require('./run-interactive.cjs');
const { keptHint } = require('./prune-hint.cjs');

const CUT = Symbol('cut');
const TIMEOUT = Symbol('timeout');
const empty = (skipped) => ({ removed: [], kept: [], failed: [], orphans: [], integration_kept: [], integration_removed: [], skipped, ms: 0 });

// Worker ids the close did not prove ended: still alive after the kill, or a kill whose outcome is not `closed`.
function unprovenWorkers(closed) {
  if (!closed) return [];
  const ids = new Set((closed.still_alive || []).map((w) => w.worker_id));
  for (const k of closed.killed || []) if (k.outcome && k.outcome !== 'closed') ids.add(k.worker_id);
  return [...ids];
}

// Returns the `worktrees_closed` block. `endedRow` is run.end's answer (null when it failed); `ce` the console (interactive)
// or null. `late` is unused on purpose: a cut sweep is named in `skipped` and never changes the exit code.
async function closeTrees({ core, runId, keep = false, landedOn = null, endedRow, closed, ce, late, say, interrupt = null, deps = {} }) { // interrupt: a headless run's (run-interrupt.cjs)
  if (!endedRow || endedRow.ended_at == null) return empty('run_end_failed');
  if (keep) return { ...empty('keep_task_worktrees'), keep_lever: true }; // the run spec's keep_task_worktrees: nothing is judged or removed, and the receipt says so
  const fast = RI.fastOf(ce);
  if (fast && fast.requested()) return empty('fast_close');
  if (interrupt && interrupt.requested()) return empty('interrupted');
  let interrupted = false, wake = null;
  const stop = new Promise((r) => { wake = r; });
  const onInterrupt = () => { interrupted = true; wake(); };
  for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, onInterrupt);
  try {
    const left = ce ? ce.leftMs(RI.SHUTDOWN_RESERVE_MS) : Infinity; // the fast close's time for the steps after this one
    // A long removal is silent otherwise: say how many trees are recorded for the run (a read of the task rows, no git), and when
    // the sweep ends say the summary with the time taken. The count is bounded and cut like the sweep: a Ctrl-C or the fast close
    // returns before any sweep starts. Nothing is said when no tree is recorded; a failed count says nothing.
    let announced = false;
    if (say) {
      const count = Promise.resolve().then(async () => {
        const { tasks } = await (deps.tasks || ((a) => core.task.list(a)))({});
        return new Set((tasks || []).filter((t) => t.run_id === runId && t.worktree && t.worktree.path && !t.worktree.removed_at).map((t) => String(t.worktree.path).toLowerCase())).size;
      }).catch(() => 0);
      const n = await Promise.race([RI.within(ce, count, 'the task-tree count', CUT, () => {}), stop.then(() => CUT)]);
      if (n === CUT || interrupted) return empty(interrupted ? 'interrupted' : 'fast_close');
      if (n > 0) { announced = true; say(`worktrees: clean-up of ${n} tree${n === 1 ? '' : 's'} is running; it can take a while, keep this window open`); }
    }
    const t0 = Date.now();
    const call = Promise.resolve().then(() => (deps.sweep || ((a) => core.task.worktreeSweep(a)))({ run_id: runId, unproven_workers: unprovenWorkers(closed), ...(landedOn ? { landed_on: landedOn } : {}), ...(Number.isFinite(left) ? { deadline_ms: left } : {}) }));
    // A cut sweep exits no sooner than its call settles: the owner's store closes after this returns, and a removal still running
    // would finish its git and then fail to record it. The call stops before its next tree once told to, so the wait is at most one
    // tree's git. The fast close's late-message is not chained here: a cut sweep is named in `skipped`, never in the exit code.
    const done = RI.within(ce, call, 'the task-tree sweep', CUT, () => {});
    const got = await Promise.race([done, stop.then(() => CUT)]);
    if (got === CUT || interrupted) {
      const why = interrupted ? 'interrupted' : 'fast_close';
      let inFlight = null;
      try { inFlight = (await Promise.resolve().then(() => (deps.cancel || ((a) => core.task.worktreeSweepCancel(a)))({ run_id: runId }))).in_flight || null; } catch { /* the wait below still bounds it */ }
      // The wait ends with the fast close's time. A removal still in flight then may finish after the store is gone and leave the tree
      // removed with its row active: it is named here, and a recorded tree is checked against git before it is handed out.
      const budget = ce ? ce.leftMs(RI.SHUTDOWN_RESERVE_MS) : Infinity;
      let timer = null;
      const outcome = await Promise.race([call.catch(() => null), new Promise((r) => { if (Number.isFinite(budget)) timer = setTimeout(() => r(TIMEOUT), budget); })]);
      clearTimeout(timer);
      if (outcome === TIMEOUT) return { ...empty(why), possibly_unrecorded: inFlight ? [inFlight] : [] };
      // A sweep that finished before the cut was seen is not called interrupted.
      return outcome ? { ...outcome, skipped: outcome.skipped === 'interrupted' ? why : outcome.skipped } : empty(why);
    }
    if (announced && got && !got.error) {
      const first = lines({ worktrees_closed: got })[0];
      if (first) say(`${first} (took ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
    return got;
  } catch (e) {
    // The call failed, but a sweep in the owner may still be inside a tree's git: the cancel stops it before its next tree and names
    // that tree, which may be removed and not recorded.
    let inFlight = null;
    try { inFlight = (await Promise.resolve().then(() => (deps.cancel || ((a) => core.task.worktreeSweepCancel(a)))({ run_id: runId }))).in_flight || null; } catch { /* nothing more is known */ }
    return { ...empty(null), error: (e && e.message) || String(e), ...(inFlight ? { possibly_unrecorded: [inFlight] } : {}) };
  } finally { for (const sig of ['SIGINT', 'SIGBREAK']) process.off(sig, onInterrupt); }
}

// The text receipt's lines: a summary, then each tree removed and each tree kept with its reason (task trees and integration trees),
// one per failure, one per orphan. Nothing when the sweep did not run or had nothing.
function lines(receipt) {
  const w = receipt.worktrees_closed;
  if (!w) return [];
  const maybe = (w.possibly_unrecorded || []).map((p) => `worktree possibly removed but not recorded: ${p}`);
  if (w.keep_lever) return ['worktrees: not swept (keep_task_worktrees)', ...maybe];
  const iRem = w.integration_removed || [], iKept = w.integration_kept || [];
  if (w.skipped && w.skipped !== 'budget' && !w.removed.length && !iRem.length) return [`worktrees: not swept (${w.skipped})`, ...maybe];
  if (w.error) return [`worktrees: sweep failed (${w.error})`, ...maybe];
  if (!w.removed.length && !w.kept.length && !w.failed.length && !w.orphans.length && !iRem.length && !iKept.length) return [];
  const named = (verb, list, what) => list.filter((x) => x && x.path).map((x) => `${what} ${verb}: ${x.path}${x.reason ? ` (${x.reason}${x.detail ? `: ${x.detail}` : ''})` : ''}${verb === 'kept' ? keptHint(x) : ''}`);
  return [`worktrees: removed ${w.removed.length}, kept ${w.kept.length}, failed ${w.failed.length}${iRem.length || iKept.length ? `; integration trees: removed ${iRem.length}, kept ${iKept.length}` : ''}`,
    ...named('removed', w.removed, 'worktree'), ...named('removed', iRem, 'integration worktree'),
    ...named('kept', w.kept, 'worktree'), ...named('kept', iKept, 'integration worktree'),
    ...w.failed.map((f) => `worktree not removed: ${f.path} (${f.code}: ${f.error})${f.remedy ? `; ${f.remedy}` : ''}`),
    ...w.orphans.map((o) => `worktree recorded by no row: ${o.path} (${o.branch})`), ...(w.landed_note ? [`worktrees: ${w.landed_note}`] : [])];
}

module.exports = { closeTrees, lines, unprovenWorkers };
