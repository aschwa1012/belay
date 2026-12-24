'use strict';
// background-hold-note.cjs — tells the run row that only the orchestrator's own background work holds the headless run open (and, later, that
// it no longer does), so `belay status` can say so: the run looks idle meanwhile. orchestrator.cjs calls sync once per poll with the tasks
// that hold it, or null, and end() as soon as the run begins to end, whatever ended it. The row is written only when that set changes, one
// write at a time, so the null of end() follows a write that was under way. A failed write is logged once, tried again at the next call, and
// never reaches the caller.
const { BG_MAX_MS } = require('./background.cjs');

function createBackgroundHoldNote({ core, log }) {
  let written = null; // the set the row names (null: none)
  let since = null;
  let logged = false;
  let over = false; // the run is ending: nothing is waited for any more
  let chain = Promise.resolve();

  async function write(tasks, remainingMs, now) {
    const key = !over && tasks && tasks.length ? JSON.stringify(tasks.map((t) => [t.task_id, t.description])) : null;
    if (key === null) since = null; else if (since === null) since = now;
    if (key === written) return;
    let hold = null;
    if (key !== null) {
      const aged = Math.max(...tasks.map((t) => (Number.isFinite(t.started_at) ? t.started_at : now))) + BG_MAX_MS;
      const deadline = remainingMs == null ? Infinity : now + remainingMs;
      hold = { since, until: Math.min(aged, deadline), until_by: deadline < aged ? 'timeout_ms' : 'task_age', tasks };
    }
    try { await core.run.setBackgroundHold({ hold }); written = key; } catch (e) {
      if (!logged) { logged = true; try { log(`the background hold was not written to the run row: ${(e && e.message) || e}`); } catch { /* the caller never depends on this */ } }
    }
  }
  const sync = (tasks, remainingMs = null, now = Date.now()) => (chain = chain.then(() => write(tasks, remainingMs, now)));
  return { sync, end() { over = true; return sync(null); } };
}

module.exports = { createBackgroundHoldNote };
