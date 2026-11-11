'use strict';
// pause-takeover.cjs — the operator's `belay pause <worker>` on a worker the ORCHESTRATOR already parked makes the pause the operator's: the
// orchestrator then cannot resume, stop, restart or replace the worker (pause-owner.cjs, core/operator-pause-holds.cjs). The park itself is
// not repeated (the process is gone, the session kept); only who holds it changes, in the record and in the `paused` row. The orchestrator's
// own repeat pause, and an operator's pause on an operator's, change nothing.

const { isOrchestratorsPause } = require('./pause-owner.cjs');

// -> the previous holder (`orchestrator:<pid>`) when the pause was taken over, else null.
async function takeOver(w, by, writeRow) {
  const prev = w.paused && w.paused.by;
  if (!isOrchestratorsPause(prev) || typeof by !== 'string' || !/^operator:\d+$/.test(by)) return null;
  w.paused = { ...w.paused, by };
  w.parkRequested = { ...(w.parkRequested || { at: w.paused.at, resultsSeen: [] }), by };
  await writeRow(w, 'paused');
  return prev;
}

module.exports = { takeOver };
