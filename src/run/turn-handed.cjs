'use strict';
// turn-handed.cjs: which hand-backs the turn that has just ended made itself. Under a plan the turn end of a hand-back is routine and wakes nobody
// (release-eval.cjs enrichWakes); the end of any other turn wakes, a question for example, also while the check of an older hand-back runs or has just
// come in. A hand-back belongs to the first turn end of its worker that is seen after it; `seen.handed` keeps the ones that have had theirs.
// Every doubt sends the wake: a turn end that stands for several turns, and one after a turn end at which the tasks could not be read.
// Not told apart: the workers are read before the tasks, so a whole turn between the two reads that hands back is taken for the turn before it.

const keyOf = (t) => `${t.id}:${t.handoff.at}`;

// The hand-back `t` carries has had its turn end (or its turn ended with an earlier life of the run: run-history.cjs).
function add(seen, t) { if (t.handoff) (seen.handed || (seen.handed = new Set())).add(keyOf(t)); }

// -> the ids of the tasks that the turn of `ev` (a turn_end) handed back. Once per event.
function handedBy(seen, tasks, runId, ev) {
  const doubt = (seen.handedUnread && seen.handedUnread.delete(ev.worker_id)) || ev.turns_skipped > 0;
  const own = new Set();
  for (const t of tasks) {
    if (t.run_id !== runId || !t.handoff || t.handoff.by !== ev.worker_id || (seen.handed && seen.handed.has(keyOf(t)))) continue;
    add(seen, t);
    if (!doubt) own.add(t.id);
  }
  return own;
}

// The turn ends of a poll that could not read the tasks: what they handed back is not known, so the next turn end of the worker cannot claim it.
function unread(seen, events) { for (const e of events) if (e.event === 'turn_end') (seen.handedUnread || (seen.handedUnread = new Set())).add(e.worker_id); }

module.exports = { add, handedBy, unread };
