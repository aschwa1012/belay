'use strict';
// relaunch-refused.cjs — a restart stops the old process, then does work before it can launch the new one (the lease hold, the text,
// the paused-run gate, the bind, the spawn). When that work is refused after the stop, no process exists and none will start, but the
// worker's last row is `stopped`: it holds its lease until the TTL and no wake can see anything. An early return (a restart that
// answered `not ready yet`) hides it from the caller as well. So the refusal ends in one terminal row: `dead`, its leases released,
// `death_established_by` naming the refusal, and the death wake that every dead row already has. The error's detail and message say
// what the write returned (argv-limit.cjs noteDeadWrite), whether or not the caller was answered early.
//
// The row is written only where the code knows no process exists:
//   - the restart is past its stop and its lease hold, the record's last row is `stopped` and it holds no child handle (a stop that ended
//     the process wrote it, or the worker was stopped before); a refusal before that point changed nothing and writes nothing;
//   - never when the old process may still be running (detail.old_process_may_be_live: the restart refused to join it, and the worker's
//     own rows go on), when shutdown refused the start (E_SHUTDOWN), or when a stop overtook the launch (stopped_during_launch);
//   - never for a resume of a parked worker (it goes back to parked, start-fail.cjs), and never over a row that is not `stopped` (a failed
//     attempt that a second launch replaces still owes its row to resume-fallback.cjs, which writes it itself).
// A command line too long for a relaunch after the stop (argv-limit.cjs, path 'restart-stopped') is the case that was handled first and
// stays as it was: it writes dead whatever the row said.

const AL = require('./argv-limit.cjs');

const ARGV_BY = 'relaunch refused: the command line was too long, so no process was started';

const isArgv = (e) => !!(e.detail && e.detail.reason === 'argv_too_long' && e.detail.path === 'restart-stopped');

// `past`: the restart is past its stop and its lease hold (manager.cjs sets it where it clears the stop request). A refusal before that
// (the hold refused, the old process did not end) touched nothing, and nothing is written for it.
function owed(w, e, resume, past) {
  if (!e || typeof e !== 'object') return false;
  if (isArgv(e)) return true;
  if (!past || resume || e.code === 'E_SHUTDOWN') return false;
  if (e.detail && (e.detail.old_process_may_be_live || e.detail.reason === 'stopped_during_launch')) return false;
  return w.state === 'stopped' && !w.child && !w.stopRequested; // stopRequested: cleared by this restart once past its stop (manager.cjs); set again only by a stop that ran inside it, whose row stands
}

// -> true when a dead row was written (the caller then restates nothing), else false.
async function settle(w, e, writeRow, resume, past) {
  if (!owed(w, e, resume, past)) return false;
  w.deathEstablishedBy = isArgv(e) ? ARGV_BY : `relaunch refused: ${e.code || 'error'}: ${e.message}`;
  w.settledState = 'dead'; // a head lookup still running from the stop restates the settled state: it must say dead, not stopped
  let row = null, threw = false;
  try { row = await writeRow(w, 'dead', { releaseLeases: true }); } catch { threw = true; /* the refusal stays the error */ }
  AL.noteDeadWrite(e, row, threw); // what the message and detail say comes from the row the write returned, never from the attempt
  return !!row;
}

module.exports = { settle, owed };
