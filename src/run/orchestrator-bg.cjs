'use strict';
// orchestrator-bg.cjs — the orchestrator's own background work (a native background subagent, a background shell command), read from the
// stream's `bg_task` events (parsers.cjs) exactly as a worker's is (background.cjs). Claude Code ends a turn with its `result` while that work
// still runs and hands the outcome back in a turn nobody asked for; a stdin close in between would leave the process waiting and the close-grace
// kill would end the work. So the idle close holds while a task is listed. The hold is bounded as a worker's is: a task older than BG_MAX_MS no
// longer holds, and the run's own timeout_ms ends it either way.
const BG = require('./background.cjs');

function createOrchestratorBg() {
  const tasks = { bgTasks: new Map(), bgTaskWaiters: new Map() }; // the shape background.cjs reads
  // The tasks still running and young enough to hold.
  const holding = (now = Date.now()) => BG.runningTasks(tasks).filter((t) => !Number.isFinite(t.started_at) || now - t.started_at < BG.BG_MAX_MS);
  return {
    note(ev) { BG.noteBgTask(tasks, ev); },
    holding,
    // Their ids, named for the hold the idle close records.
    holds: (now) => holding(now).map((t) => `background:${t.task_id}`),
  };
}

module.exports = { createOrchestratorBg };
