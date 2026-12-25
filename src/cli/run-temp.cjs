'use strict';
// run-temp.cjs — the run's close removes the temp folders of its workers (src/run/worker-temp.cjs). The orchestrator's adapter does it in
// its own shutdown, but Claude Code ends the adapter a few hundred ms after the session, and one that crashed before a --continue left
// its workers' folders too. `belay run` outlives them all, so it finishes the work while it still owns the store (no other process can
// carry the run on meanwhile). A folder is kept on any doubt: a parked worker, one whose process still answers (an earlier close may have
// marked it dead without ending it), a close that could not read the workers, a run folder another project or process may use. Never the
// run's failure.

const RI = require('./run-interactive.cjs');
const WT = require('../run/worker-temp.cjs');
const { pidAlive } = require('../core/lock.cjs');
const { unprovenWorkers } = require('./run-trees.cjs');

const BOUND_MS = 30000; // the longest the removal holds the run's end; what is left goes once idle for a day (worker-temp.cjs sweep)
const SAY_AFTER_MS = 3000; // a removal that takes longer is announced
const ENDED = ['stopped', 'dead', 'forgotten'];

// Returns the receipt's `worker_temp` block, or null when the run's end was not written or its workers were not closed.
async function closeTemp({ core, runId, dataDir, endedRow, closed, ce = null, interrupt = null, say = null, boundMs = BOUND_MS, sayAfterMs = SAY_AFTER_MS, root }) { // interrupt: a headless run's (run-interrupt.cjs)
  if (!endedRow || endedRow.ended_at == null || !closed) return null;
  if ((closed.errors || []).length) return { error: 'the close could not read the run\'s workers' };
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; };
  for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, onInterrupt);
  const told = say ? setTimeout(() => say(`belay: removing the workers' temp folders; this can take up to ${Math.round(boundMs / 1000)} seconds`), sayAfterMs) : null;
  try {
    const t0 = Date.now();
    const unproven = new Set(unprovenWorkers(closed));
    const rows = ((await core.worker.list({ states: ENDED })).workers || []).filter((w) => w.run_id === runId && !unproven.has(w.id) && !(w.pid != null && pidAlive(w.pid)));
    const stop = () => interrupted || (!!interrupt && interrupt.requested()) || Date.now() - t0 >= boundMs || (!!ce && ce.leftMs(RI.END_RESERVE_MS) <= 0);
    return await WT.removeRun(runId, new Set(rows.map((w) => w.id)), { dataDir, stop, ...(root ? { root } : {}) });
  } catch (e) { return { error: (e && e.message) || String(e) }; }
  finally { clearTimeout(told); for (const sig of ['SIGINT', 'SIGBREAK']) process.off(sig, onInterrupt); }
}

// The text receipt's line, only when something was left that should have gone.
function lines(receipt) {
  const t = receipt.worker_temp;
  if (!t) return [];
  if (t.error || t.why) return [`worker temp folders: not removed (${t.error || t.why})`];
  if (!t.failed.length) return [];
  const why = t.failed.some((f) => f.code) ? 'a program may have a file in them open' : 'the time for it ran out';
  return [`worker temp folders: ${t.failed.length} not fully removed (${why}), in ${WT.runDirOf(receipt.run_id).replace(/\\/g, '/')}`];
}

module.exports = { closeTemp, lines };
