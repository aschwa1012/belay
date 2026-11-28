'use strict';
// midturn.cjs — what belay knows about the turn a Claude Code worker is in, from the stream's own boundaries (system/init opens a
// turn, `result` closes it, tool_use and tool_result bracket a tool call), and what becomes of a message written while a turn runs.
//
// Measured on Claude Code 2.1.321 (a stream recorded on 2.1.281 agrees):
// a message written mid-turn while a tool call is open is read INSIDE that turn, at the next tool result (one turn, one `result`, no new
// init). A message written while the model is generating text, with no tool call left in the turn, waits for the turn to end and then
// runs as a new turn (a `result`, then a new init). The stream never echoes the user message, so a read is never seen; only two things
// can be said afterwards: "queued to a new turn" (a `result`, then a new init, after the write) and "taken inside the running
// turn" (a tool result passed with no turn end since the write) are both inferences, and are marked as such (a turn the worker starts itself gives the same init).
//
// `turnEnded` (worker.cjs) is cleared only by belay's own writes, so a turn the substrate starts by itself (a background task finishing, a
// message from another session) leaves it set. `streamTurnOpen` is the init/result pair's own fact: a turn is running if belay wrote
// into it OR the stream opened it. The outcomes of the mid-turn writes are kept in <worker dir>/mid-writes.json for worker_last_reply.

const fs = require('node:fs');
const path = require('node:path');

const KEEP = 8;
const FILE = 'mid-writes.json';

function reset(w) { // a new process: no turn is open, and a write still undecided stays undecided for good
  w.streamTurnOpen = false; w.openTools = 0;
  let changed = false;
  for (const m of w.midWrites || []) if (m.outcome === null || m.outcome === 'turn_ended_first') { m.outcome = 'process_ended'; m.basis = 'the process ended before the stream showed what became of it'; changed = true; }
  if (changed) save(w);
}

const isMid = (w) => !w.turnEnded || !!w.streamTurnOpen;
const toolOpen = (w) => (w.openTools || 0) > 0;
// A turn whose end can still start a release evaluation: open, or ended in the stream and not yet handed to startRelease. `pendingTurnEnd` is a parsed
// result whose onTurnEnd has not begun (set at ingest); `turnClosing` is set where onTurnEnd marks the turn ended and cleared by startRelease, so the
// two cover the whole span from the parsed result to the evaluation's start, whatever write is in flight on the worker's queue.
const turnOwed = (w) => isMid(w) || !!w.pendingTurnEnd || !!w.turnClosing;

function save(w) {
  try { fs.writeFileSync(path.join(w.dir, FILE), JSON.stringify({ worker_id: w.id, messages: w.midWrites || [] })); } catch { /* the answer never depended on this file */ }
}

// A message was just written while a turn ran. `turn` is the turn that was running (turns ended + 1).
function noteWrite(w, turn, wasToolOpen) {
  w.midWrites = w.midWrites || [];
  w.midWrites.push({ written_at: Date.now(), turn, tool_open: wasToolOpen, write_index: w.parser ? w.parser.writeIndex : null, outcome: null, basis: null });
  while (w.midWrites.length > KEEP) w.midWrites.shift();
  save(w);
}

function decide(w, matches, outcome, basis) {
  let changed = false;
  for (const m of w.midWrites || []) if (matches(m)) { m.outcome = outcome; m.basis = basis; changed = true; }
  if (changed) save(w);
}

// Called for every parsed event of a Claude Code worker, before the rest of ingest.
function onEvent(w, e) {
  if (e.kind === 'ready') {
    w.streamTurnOpen = true; w.openTools = 0;
    // Exact only while belay made no later write: with one, the init could be that write's, and the outcome stays undecided.
    const last = w.parser ? w.parser.writeIndex : null;
    decide(w, (m) => m.outcome === 'turn_ended_first' && m.write_index === last, 'started_new_turn', 'inferred: a turn ended and a new one began after the write, and belay wrote nothing since; a turn the worker starts itself looks the same');
  } else if (e.kind === 'tool_use') w.openTools = (w.openTools || 0) + 1;
  else if (e.kind === 'tool_result') {
    w.openTools = Math.max(0, (w.openTools || 0) - 1);
    const at = e.at || Date.now();
    decide(w, (m) => m.outcome === null && at >= m.written_at, 'taken_inside_turn', 'inferred: a tool result passed after the write with no turn end between; the stream never echoes the text');
  } else if (e.kind === 'turn_end' || e.kind === 'turn_failed') {
    w.streamTurnOpen = false; w.openTools = 0;
    const at = e.at || Date.now();
    decide(w, (m) => m.outcome === null && at >= m.written_at, 'turn_ended_first', 'a result ended the turn after the write with no tool result in between; if the text was not taken inside the turn it starts the next one (a new init, with no later write by belay, confirms it)');
  }
}

// What the plain answer says about the text. `wasMid` and `wasTool` are read BEFORE the write (a write clears turnEnded).
function plainFacts(w, wasMid, wasTool) {
  const turn = w.turns + 1;
  if (!wasMid) return { mid_turn: false, turn_state: 'started', note: `worker was between turns; this message started turn ${turn}` };
  const later = 'worker_last_reply says afterwards whether the text was taken inside the turn or started the next one';
  if (!w.readyAt) return { mid_turn: true, turn_state: 'running', tool_open: false, note: `worker is still starting its first turn; the text is on its stdin. It is read inside that turn at a tool result, or starts turn 2 if the turn ends without one; ${later}` };
  if (wasTool) return { mid_turn: true, turn_state: 'running', tool_open: true, note: `worker was mid-turn (turn ${turn}) with a tool call open when the text was written; the text is on its stdin. Claude Code reads it at that call's result, inside turn ${turn}, and the turn goes on; belay does not see the read, and ${later}` };
  return { mid_turn: true, turn_state: 'running', tool_open: false, note: `worker was mid-turn (turn ${turn}) with no tool call open when the text was written; the text is on its stdin. If the turn goes on to a tool call it is read at that call's result, inside turn ${turn}; if the turn ends without one it starts turn ${turn + 1}. belay cannot tell which yet; ${later}` };
}

// worker_last_reply's view of the file: the recent mid-turn writes, newest last.
function read(dataDir, workerId) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'workers', workerId, FILE), 'utf8'));
    return Array.isArray(j.messages) && j.messages.length ? j.messages.map((m) => ({ written_at: m.written_at, turn: m.turn, tool_open: m.tool_open, outcome: m.outcome || 'undecided', basis: m.basis || 'the stream has not shown what became of it yet' })) : null;
  } catch { return null; }
}

module.exports = { reset, isMid, turnOwed, toolOpen, noteWrite, onEvent, plainFacts, read, FILE };
