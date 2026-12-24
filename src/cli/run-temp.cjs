'use strict';
// run-temp.cjs — the run's close removes the temp folders of its workers (src/run/worker-temp.cjs). The orchestrator's adapter does it in
// its own shutdown, but Claude Code ends the adapter a few hundred ms after the session, and one that crashed before a --continue left
// its workers' folders too. `belay run` outlives them all, so it finishes the work while it still owns the store (no other process can
// carry the run on meanwhile). A worker that is parked, or that the close could not prove ended, keeps its folder. Never the run's failure.

const RI = require('./run-interactive.cjs');
const WT = require('../run/worker-temp.cjs');
const { unprovenWorkers } = require('./run-trees.cjs');

const BOUND_MS = 30000; // the longest the removal holds the run's end; what is left goes once idle for a day (worker-temp.cjs sweep)
const ENDED = ['stopped', 'dead', 'forgotten'];

// Returns the receipt's `worker_temp` block, or null when the run's end was not written or its workers were not closed.
async function closeTemp({ core, runId, endedRow, closed, ce = null, boundMs = BOUND_MS, root }) {
  if (!endedRow || endedRow.ended_at == null || !closed) return null;
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; };
  for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, onInterrupt);
  try {
    const t0 = Date.now();
    const unproven = new Set(unprovenWorkers(closed));
    const rows = ((await core.worker.list({ states: ENDED })).workers || []).filter((w) => w.run_id === runId && !unproven.has(w.id));
    const stop = () => interrupted || Date.now() - t0 >= boundMs || (!!ce && ce.leftMs(RI.END_RESERVE_MS) <= 0);
    return await WT.removeRun(runId, new Set(rows.map((w) => w.id)), { stop, ...(root ? { root } : {}) });
  } catch (e) { return { error: (e && e.message) || String(e) }; }
  finally { for (const sig of ['SIGINT', 'SIGBREAK']) process.off(sig, onInterrupt); }
}

// The text receipt's line, only when something was left that should have gone.
function lines(receipt) {
  const t = receipt.worker_temp;
  if (!t) return [];
  if (t.error) return [`worker temp folders: not removed (${t.error})`];
  if (!t.failed.length) return [];
  const why = t.failed.some((f) => f.code) ? 'a program may have a file in them open' : 'the time for it ran out';
  return [`worker temp folders: ${t.failed.length} not fully removed (${why}), in ${WT.runDirOf(receipt.run_id).replace(/\\/g, '/')}`];
}

module.exports = { closeTemp, lines };
