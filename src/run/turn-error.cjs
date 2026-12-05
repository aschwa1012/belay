'use strict';
// turn-error.cjs — a Claude Code turn that ended in an error, as the worker row's `turn_error` { turn, subtype }.
// Recorded only when belay did not cut the turn itself: a park's own interrupt (`afterInterrupt`, worker.cjs onTurnEnd) and a
// worker_message or stand-down interrupt (`w.interrupting`, set before the interrupt goes out, cleared only after the cut turn's
// own result has been handled) end a turn in `error_during_execution` that is not a failure. The stream cannot tell a cut from an
// execution error that coincided, so one that coincides with belay's own interrupt reads as a cut. `e.at` is the parse time of the
// result, compared with the interrupt's own start, so a later turn, parsed after the interrupt returned, is judged on its own.
// The subtype is Claude Code's own word (error_during_execution, error_max_turns, ...); anything else is dropped to null.
function of(w, e, afterInterrupt) {
  if (!e.is_error || afterInterrupt) return null;
  if (w.interrupting && e.at >= w.interrupting.at) return null;
  return { turn: w.turns, subtype: typeof e.subtype === 'string' && /^[a-z][a-z_]{0,47}$/.test(e.subtype) ? e.subtype : null };
}

module.exports = { of };
