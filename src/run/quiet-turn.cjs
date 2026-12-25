'use strict';
// quiet-turn.cjs: a turn of a worker whose end is belay's own doing and tells the orchestrator nothing. The run manager says so in a ledger event
// (kind `quiet_turn`), written before the turn's row, because the run process that writes the wakes is another process. There the turn's wake is dropped
// if it carries nothing else: the check of a hand-back, an error, changed files or an earlier turn still send it.
// Every doubt sends the wake: an event that was not written or cannot be read, another process of the worker, a message that came meanwhile.
//
// Three cases:
//   - the first turn of a worker that a run's resume brought back with nothing to do (pause.cjs). A relaunch needs a first message, so it costs a turn, and
//     that turn has no result;
//   - the first turn of a worker that the plan restarts to give it its next task (next-task.cjs): the task is given once that turn is over;
//   - a turn that worker_message with interrupt cut: the worker is at work on the message, and the end of the turn it started wakes. When the message
//     cannot follow, the caller, the orchestrator, is told so. A turn cut by a stand-down is not quiet: the user may have moved the task (`belay task
//     assign`), and a worker that does not take the notice is stopped, which wakes nobody.

const KIND = 'quiet_turn';

// The first turn of the next launch is quiet, unless something is asked of the worker before it ends (worker.cjs turnStarted forgets it).
const expect = (w) => { w.quietNext = w.launches + 1; };
const forget = (w) => { w.quietNext = null; };

// At a turn's end, in the tick in which those who wait for the turn are answered: an interrupter that still waits then writes its message, and one that gave up
// before (a slow store) reported that the message was not sent, and the end of the turn wakes.
function judge(w, e, afterInterrupt) {
  const resumed = w.quietNext != null && w.quietNext === w.launches && !w.turnError;
  w.quietWhy = afterInterrupt ? null : require('./turn-error.cjs').cutForMessage(w, e) && !w.interrupting.standDown ? 'cut for a message' : resumed ? 'resumed with nothing to do' : null;
  forget(w);
}

// The event, before the turn's row is written.
async function note(w, ctx) {
  const why = w.quietWhy; w.quietWhy = null;
  const rec = ctx.core && ctx.core.memory && ctx.core.memory.recordEvent;
  if (!why || typeof rec !== 'function' || (ctx.shutdownFlags && ctx.shutdownFlags.closed)) return;
  try { await rec({ kind: KIND, worker_id: w.id, message: JSON.stringify({ turn: w.turns, pid: w.pid, why }) }); } catch (e) {
    w.lastError = { where: 'quiet-turn', code: e && e.code, message: e && e.message };
  }
}

const bare = (e) => e.event === 'turn_end' && !e.turn_error && !e.files_changed && !(e.evaluated && e.evaluated.length) && !(e.evaluating && e.evaluating.length);

// The wake side: the events without the ends of quiet turns. `workers`: the poll's worker rows, whose pid says the event is of the present process.
async function drop(core, runId, events, workers) {
  if (!events.some(bare) || !core.memory || typeof core.memory.events !== 'function') return events;
  const quiet = new Set();
  try {
    for (const ev of ((await core.memory.events({ run_id: runId, kinds: [KIND] })) || {}).events || []) {
      if (ev.kind !== KIND) continue;
      try { const m = JSON.parse(ev.message); quiet.add(`${ev.worker_id}:${m.turn}:${m.pid}`); } catch { /* not readable: the wake goes */ }
    }
  } catch { return events; }
  if (!quiet.size) return events;
  const pidOf = new Map((workers || []).map((r) => [r.id, r.pid]));
  const isQuiet = (e) => { for (let t = e.turn - (e.turns_skipped || 0); t <= e.turn; t += 1) if (!quiet.has(`${e.worker_id}:${t}:${pidOf.get(e.worker_id)}`)) return false; return true; };
  return events.filter((e) => !(bare(e) && isQuiet(e)));
}

module.exports = { KIND, expect, forget, judge, note, drop };
