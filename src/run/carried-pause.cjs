'use strict';
// carried-pause.cjs — the parked workers of a pause that an earlier run process recorded and died under (`belay run --continue`).
// run-pause.cjs holds the run again (adopt) and resumes it; this file relaunches the workers that resume could not reach yet.

const RETRY_MS = 1000;

// A relaunch that reached no worker adapter: the new orchestrator's adapter opens its pipe at its first belay call, so right after a
// resume it is not there yet. The adapter's own refusal, and a ticket the owner refused, are answers and not this.
function adapterNotUp(receipt) {
  const last = receipt && !receipt.success && Array.isArray(receipt.ladder) ? receipt.ladder[receipt.ladder.length - 1] : null;
  return !!last && last.ok === false && (last.rung === 4 || (last.rung === 3 && !receipt.error));
}

// The parked workers a resume could not reach, relaunched once the adapter is up. A parked worker holds the run open, so one that cannot be
// relaunched is told to `onLeft(worker_id, message)`. `ended()` ends the wait; while `held()` (paused again, or a pause or resume under way)
// nothing is relaunched.
function createLateRelaunch({ core, resumeWorker, ended, held, onLeft = null, retryMs = RETRY_MS }) {
  const waiting = [];
  let caller = null;
  let timer = null;

  async function pass() {
    while (waiting.length && !ended() && !held()) {
      const id = waiting[0];
      const receipt = await resumeWorker(id, caller);
      if (adapterNotUp(receipt)) return;
      waiting.shift();
      if (receipt.success) continue;
      let row = null;
      try { row = await core.worker.get({ worker_id: id }); } catch { /* unreadable: say it */ }
      if (row && row.state !== 'paused') continue; // resumed, stopped or forgotten by hand meanwhile
      if (onLeft && !ended()) { try { onLeft(id, (receipt.error && receipt.error.message) || receipt.reason || 'unknown'); } catch { /* the caller's hook never fails a relaunch */ } }
    }
  }
  function arm() {
    if (timer || !waiting.length || ended()) return;
    timer = setTimeout(() => { pass().catch(() => {}).then(() => { timer = null; arm(); }); }, retryMs);
    if (timer.unref) timer.unref();
  }
  return { add(ids, by) { waiting.push(...ids.filter((id) => !waiting.includes(id))); caller = by; arm(); } };
}

module.exports = { adapterNotUp, createLateRelaunch };
