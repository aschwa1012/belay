'use strict';
// orchestrator-writes.cjs — the headless orchestrator's stdin writes: one line to the child (the prompt or a wake) and one wake event
// rendered and delivered. Moved verbatim out of orchestrator.cjs (its line budget); `hold` is read through `getHold` because the run hold is
// created after this and itself writes through `writeStdinLine`.
const crypto = require('node:crypto');

function createWrites({ child, state, parser, silence, t0, getHold, planned, dataDir, runId, wakeText, defer = () => false }) { // defer: budget-close.cjs keeps a wake back while a turn end over the budget is not decided
  // Writes one line to the child's stdin in the shape both the prompt and a wake take, and records
  // what was written on the FIFO, keyed by the parser's own write index (5b-2: the parser correlates
  // a turn to this exact write by the order of `system/init`, not by FIFO position), so a later turn
  // end can tell what it answered. `forWorkerId` is null for the prompt itself; `wakeRecord` is the
  // exact object pushed to `state.wakes` for a worker's wake, so a later match can stamp it directly.
  function writeStdinLine(text, forWorkerId, wakeRecord) {
    if (child.stdin && child.stdin.destroyed || state.stdinError) return false; // the pipe is broken: nothing was written, so nothing is recorded
    try {
      // The uuid is what the substrate's `command_lifecycle` events name this write by (pending-writes.cjs).
      const uuid = crypto.randomUUID(); silence.wrote(uuid); // before the write: Claude Code's acknowledgement of it is not output (orchestrator-silence.cjs)
      const line = JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
      child.stdin.write(line);
      const index = parser.noteStdinWrite(uuid);
      state.pendingWrites.push({ index, worker_id: forWorkerId, at_ms: Date.now() - t0, wakeRecord: wakeRecord || null });
      return true;
    } catch { return false; } // the child died before it could take this write; the exit handler settles the run
  }
  // One wake event from diffWorkers: render its text, write it to stdin (unless the run is already finishing, in which case it is
  // suppressed and named why), and record it either way. No worker output reaches `text`: `wakeText` carries only the id, the turn and the exit facts.
  // `orchestrator_idle_at_write` reads `state.idle` HERE, at the instant of the write, not a snapshot a store round trip can leave stale (5b).
  function writeWake(ev) {
    if (state.finishing) {
      state.wakesSuppressed.push({ ...ev, reason: 'stdin already closed when this event was found' });
      return;
    }
    if (defer(ev)) return;
    // ADR 0074: a policy exception is delivered once: the wake claims it (run-digest.cjs), and a claim already held means it was told. A claim that
    // cannot be made delivers the wake: an exception is never lost for want of a file.
    // A worker death or stale record has the same key, and is claimed only once a plan is in force (the plan's relaunch and silence steps read the claim).
    const uid = require('./run-digest.cjs').wakeUid(ev);
    if (uid && (ev.exception || ev.event === 'policy_done' || ev.event === 'instructions_changed' || planned.value())) {
      let won = true;
      try { won = require('./run-digest.cjs').claimException({ dataDir, runId, uid }); } catch { won = true; }
      if (!won) { state.wakesSuppressed.push({ ...ev, reason: 'already delivered (its claim is held)' }); return; }
    }
    const text = wakeText(ev);
    const rec = require('./wake-record.cjs').wakeRecord(ev, text, Date.now() - t0, state.idle);
    if (!ev.unheld && getHold().holdWake(rec, text)) return; // 6f design item 2: held while paused, never suppressed; the budget pause's own wake is the one not held
    if (writeStdinLine(text, ev.worker_id, rec)) state.wakes.push(rec);
    else state.wakesSuppressed.push({ ...ev, reason: 'stdin was broken when this event was found' });
  }
  return { writeStdinLine, writeWake };
}

module.exports = { createWrites };
