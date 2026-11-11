'use strict';
// pause-owner.cjs — whose pause is it, and what an orchestrator may do about it. ONE place to change the ruling: the orchestrator may lift
// only its OWN pauses. A worker the operator parked, or that a run pause parked (the operator's, a budget's, an embedder failure's), comes
// back only by the operator's `belay resume`. worker_resume refuses it (mcp/pause-tools.cjs); so does worker_stop, because a stop frees the
// worker's pause record and a worker_restart of the stopped worker would bring the same session back, running (the lifted pause by another
// route). The operator's CLI resumes and stops anything; a restart of a paused worker is refused for it too (resume first).

const { fail } = require('./errors.cjs');

// A pause records `by` as `<role>:<pid>` (control.cjs); `[...]` after it is a run pause's cause.
const isOrchestratorsPause = (pausedBy) => typeof pausedBy === 'string' && pausedBy.startsWith('orchestrator:');

// readRow(id) -> the worker's current row (or null for no such worker). `w` is the manager's own record, whose park or launch-held park
// shows a pause still under way (the row then reads `stopping`, not `paused`). Refuses E_PAUSED when the worker is paused, or being
// parked, by anyone but the orchestrator, and refuses (nothing done) when the row cannot be read: a safety rule never fails open.
async function refuseStopOfOthersPause(readRow, id, verb = 'worker_stop', w = null) {
  const inFlight = (w && ((w.parkRequested && w.parkRequested.by) || (w.pauseOnLaunch && w.pauseOnLaunch.by))) || null;
  let row = null;
  try { row = await readRow(id); } catch (e) { row = undefined; }
  if (row === undefined && inFlight == null) fail('E_PRECONDITION', `${verb}: could not read worker ${id}'s row, so whether the operator paused it is not known; nothing was done`, { worker_id: id });
  const by = inFlight != null ? inFlight : (row && row.state === 'paused' ? row.paused_by : null);
  if (by == null || isOrchestratorsPause(by)) return;
  fail('E_PAUSED', `${verb}: worker ${id} is paused by ${by}, not by the orchestrator. A stop would free it to be restarted, which lifts the pause by another route, so the orchestrator may not stop it. The operator resumes it (belay resume ${id}) or stops it (belay worker stop ${id})`, { worker_id: id, paused_by: by, resumable_by: 'operator' });
}

module.exports = { isOrchestratorsPause, refuseStopOfOthersPause };
