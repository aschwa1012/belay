'use strict';
// orchestrator-turn-error.cjs — whether the headless orchestrator's latest turn failed on its own (a usage limit, an outage, an expired login, a
// turn cap): Claude Code ends such a turn with an error result, and the loop used to take it for a finished one and close the run as a good run.
// Kept from the turn's own result until a turn ends well, so the close can say that the run ended on a failed turn, in Claude Code's words
// (redacted, cleaned and cut to one line; belay does not guess which kind of failure it was).
//
// A turn belay cut itself is not a failure. The only interrupt a headless orchestrator gets is a run pause's (run-hold.cjs), and its cut turn ends in
// an error result too: while the run is paused, or, when the pause gave up waiting for that turn's end, at some later moment, once. Nor is a turn
// that ends after the run was told to close (belay stop, the time limit): `closing()`.

const TEXT_MAX = 200; // bytes of the quoted text

function textOf(ev) {
  const raw = [ev.text, ev.error_text].find((x) => typeof x === 'string' && x.trim()) || String(ev.subtype || 'no message').replace(/_/g, ' ');
  return require('./review-wake.cjs').clean(require('../core/redact.cjs').redact(raw).text, TEXT_MAX);
}

// `hold`: the run's hold (run-hold.cjs), read at each turn end before it hears of that turn.
function createTurnError({ hold, nowMs, closing = () => false }) {
  let last = null; // { turn, subtype, text, at_ms }
  const seen = new Set(); // pauses whose late turn has ended
  return {
    onTurnEnd(ev, turn) {
      const p = hold.pauses[hold.pauses.length - 1];
      const late = !!p && p.interrupt.turn_was_running && !p.interrupt.turn_ended && !seen.has(p);
      if (late) seen.add(p);
      if (!ev.is_error) { last = null; return; }
      if (late || hold.isPaused() || closing()) return;
      last = { turn, subtype: ev.subtype || null, text: textOf(ev), at_ms: nowMs() };
    },
    // The end reason of a run that ends on the failed turn (never the words "stdin closed", the sentence a good run ends with), or null when the latest turn did not fail.
    reason: (how) => (last ? `the orchestrator's last turn failed: "${last.text}"; ${how}` : null),
    record: () => last,
  };
}

module.exports = { createTurnError };
