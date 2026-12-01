'use strict';
// wait-facts.cjs: the facts about a worker that no wake carries, derived once for both callers (wait.cjs and the
// orchestrator's `status`). Each is read from this run manager's own record of the worker, never from a row's claim.
//   queued_dropped: messages queued during a compaction that a pause, park or relaunch dropped (ADR 0058).
//   previous_row_dropped: the previous process's terminal row a relaunch overtook (exit.cjs lifeWrite), for the current life only.
//   idle_without_task: the worker is live, between turns for the reminder threshold, and holds no worker lease (idle-remind.cjs).

const IDLE = require('./idle-remind.cjs');

const dropped = (w) => (w.queuedDropped && w.queuedDropped.length ? { queued_dropped: w.queuedDropped } : {});
const priorRow = (w) => (w.droppedRow && w.droppedRow.launch === w.launches ? { previous_row_dropped: w.droppedRow } : {});

// The routine row of a Codex worker: its process ends cleanly after each turn (state `idle`, exit code 0, no signal) and the next
// message launches the next process before that row is written, so the drop is the rule there (exit.cjs lifeWrite). `status` is read far
// more often than a wait, so it leaves that row out: the routine case is not reported on purpose, and the internal per-worker wait still
// carries it. A row that says dead or stopped, or has a non-zero code or a signal, is news and is shown.
const routineRow = (r) => r.state === 'idle' && r.exit_code === 0 && (r.exit_signal == null);
const statusPriorRow = (w) => (priorRow(w).previous_row_dropped && !routineRow(w.droppedRow) ? priorRow(w) : {});

// worker id -> the facts that hold now, for the manager's records. A worker with nothing to say is absent; the task rows are read only
// when some record has been idle long enough (idle-remind.cjs idleRecords).
async function byWorker(core, records) {
  const list = [...records];
  const out = {};
  for (const w of list) {
    const f = { ...dropped(w), ...statusPriorRow(w) };
    if (Object.keys(f).length) out[w.id] = f;
  }
  for (const id of await IDLE.idleRecords(core, list)) out[id] = { ...(out[id] || {}), idle_without_task: true };
  return out;
}

module.exports = { dropped, priorRow, byWorker };
