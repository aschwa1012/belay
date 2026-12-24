'use strict';
// background.cjs — build step 6e-4, ADR 0023 amendment 1
// decision 1, item 5. A worker's Claude-Code-only background Bash tasks, tracked from the parser's own
// `bg_task` event (parsers.cjs), and the one thing a park does about them: stop every task still running
// (`stop_task` over stdin, the same synchronous stdin-liveness check pause.cjs's own interrupt uses —
// never a write to an ended stdin). `onInitWhilePaused` (the unsolicited-turn interception) is gone with
// the live-paused design it belonged to (ADR 0023 amendment 2 decision 4): a parked worker has no process
// left to start a turn on its own.

const crypto = require('node:crypto');
const { holdsLease } = require('./lease-reads.cjs');

const TERMINAL_TASK_STATUSES = ['completed', 'killed', 'failed', 'stopped'];

// A task that is over: a terminal status, or `gone` (dropped from the substrate's list with none seen).
const ended = (status) => TERMINAL_TASK_STATUSES.includes(status) || status === 'gone';

function resolveBgTaskWaiters(w, taskId) {
  const arr = w.bgTaskWaiters.get(taskId);
  if (!arr) return;
  w.bgTaskWaiters.delete(taskId);
  for (const r of arr) r();
}

function setStatus(w, taskId, status, at) {
  const t = w.bgTasks.get(taskId);
  if (t) t.status = status;
  else w.bgTasks.set(taskId, { task_id: taskId, description: null, status, started_at: at });
  if (TERMINAL_TASK_STATUSES.includes(status)) resolveBgTaskWaiters(w, taskId);
}

// `started` adds a running task (only ever called for `is_backgrounded: true`, the parser's own gate);
// `status`/`notified` set its status, ignoring one with none to act on; `list` replaces the whole set
// with the substrate's own listing (ADR 0023 amendment 2 item 5: a task that drops out of
// `background_tasks_changed` is removed outright, not merely flagged, and any waiter on it is resolved).
function noteBgTask(w, e) {
  if (e.op === 'started') {
    if (!w.bgTasks.has(e.task_id)) w.bgTasks.set(e.task_id, { task_id: e.task_id, description: e.description || null, status: 'running', started_at: e.at });
    return;
  }
  if (e.op === 'status' || e.op === 'notified') {
    if (!e.status) return;
    setStatus(w, e.task_id, e.status, e.at);
    return;
  }
  if (e.op === 'list') {
    const listed = new Set(e.tasks || []);
    for (const id of [...w.bgTasks.keys()]) {
      if (!listed.has(id)) { w.bgTasks.delete(id); resolveBgTaskWaiters(w, id); }
    }
    for (const id of listed) {
      if (!w.bgTasks.has(id)) w.bgTasks.set(id, { task_id: id, description: (e.descriptions && e.descriptions[id]) || null, status: 'running', started_at: e.at }); // a command moved to the background mid-way is first named here
    }
  }
}

function runningTasks(w) {
  return [...w.bgTasks.values()].filter((t) => !TERMINAL_TASK_STATUSES.includes(t.status));
}

// The row fact `bg_running`: a background task of this worker is running now, from the stream's own task events (never the worker's words).
// Bounded by the task's age, so a command that hangs stops holding the run open once BG_MAX_MS has passed since it started.
const BG_MAX_MS = 30 * 60 * 1000;
const bgRunning = (w, now = Date.now()) => runningTasks(w).some((t) => !Number.isFinite(t.started_at) || now - t.started_at < BG_MAX_MS);

// The fact the row carries: a command is running AND the worker still holds an unreleased lease (`bgLeased`, read by syncRow). A worker that handed
// back and left a dev server or a watcher running owes the run nothing, so it reads as idle, as it always did.
const bgFact = (w, now) => bgRunning(w, now) && w.bgLeased === true;

// The row says what bgFact says, within one poll: the run manager's poll calls this, so a task that starts or ends (or ages out) or a lease that is
// released between turns, when no event rewrites the row, still reaches the store. The lease is read only while a command runs; a failed read keeps
// the last answer.
async function syncRow(w, ctx) {
  if (w.substrate !== 'claude-code' || w.state !== 'running' || w.settled || w.bgSyncing || w.parkRequested || w.stopRequested || w.op) return;
  const running = bgRunning(w);
  if (!running && !w.rowBg && !w.bgLeased) return;
  w.bgSyncing = true;
  try {
    if (!running) w.bgLeased = false;
    else if (ctx.core && ctx.core.task && ctx.core.task.list) {
      try {
        const tasks = ((await ctx.core.task.list({ states: ['assigned'] })) || {}).tasks || [];
        w.bgLeased = tasks.some((t) => holdsLease(t) && t.lease.holder === w.id && t.lease.holder_role === 'worker');
      } catch { /* the last answer stands */ }
    }
    if (!!w.rowBg !== bgFact(w)) {
      w.queue = w.queue.then(() => (w.settled || w.state !== 'running' ? null : ctx.writeRow(w, 'running'))).catch((e) => {
        w.lastError = { where: 'worker.write/bg-running', code: e && e.code, message: e && e.message };
      });
      await w.queue;
    }
  } catch (e) {
    w.lastError = { where: 'worker.write/bg-running', code: e && e.code, message: e && e.message };
  } finally { w.bgSyncing = false; }
}

// Bounded, within what is left of `ms`, for `taskId`'s own status to turn terminal — the
// control_response only says the stop request was accepted, not that the task has actually stopped
// (bg-probe.cjs receipts/bg-midturn: control_response success arrives before the task_updated killed
// line). Resolves at once if it already has.
function waitTaskTerminal(w, taskId, ms) {
  return new Promise((res) => {
    const cur = w.bgTasks.get(taskId);
    if (!cur || TERMINAL_TASK_STATUSES.includes(cur.status)) return res(null); // gone from the substrate's own list (noteBgTask 'list'): nothing is left to wait for
    const fn = () => { clearTimeout(t); res(null); };
    const t = setTimeout(() => {
      const arr = w.bgTaskWaiters.get(taskId);
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
      res(null);
    }, Math.max(0, ms));
    if (t.unref) t.unref();
    if (!w.bgTaskWaiters.has(taskId)) w.bgTaskWaiters.set(taskId, []);
    w.bgTaskWaiters.get(taskId).push(fn);
  });
}

// The task's last known status. One dropped from the substrate's list keeps the terminal status seen before it went; a drop with none
// seen is gone (not running), never the stale running status of the snapshot taken when the stop began.
function statusAfter(w, task) {
  const st = (w.bgTasks.get(task.task_id) || task).status;
  return w.bgTasks.has(task.task_id) || ended(st) ? st : 'gone';
}

async function stopOne(w, task, boundMs, t0) {
  const requestId = 'belay-stop-task-' + crypto.randomUUID();
  let controlResolve;
  const controlP = new Promise((res) => { controlResolve = res; });
  w.controlWaiters.set(requestId, controlResolve);
  // The same synchronous stdin re-check pause.cjs's own interrupt uses: this either sends cleanly or
  // correctly reports sent:false — never a stale sent:true for a write that in fact failed.
  const stdin = w.child && w.child.stdin;
  let sent = !!stdin && !stdin.destroyed && !stdin.writableEnded;
  if (sent) {
    try {
      stdin.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'stop_task', task_id: task.task_id } }) + '\n');
    } catch { sent = false; }
  }
  const timer = new Promise((res) => { const t = setTimeout(() => res(null), Math.max(0, boundMs - (Date.now() - t0))); if (t.unref) t.unref(); });
  const controlEv = sent ? await Promise.race([controlP, timer]) : null;
  w.controlWaiters.delete(requestId);
  await waitTaskTerminal(w, task.task_id, boundMs - (Date.now() - t0));
  return {
    task_id: task.task_id, description: task.description, request_id: requestId, sent,
    response_subtype: controlEv ? controlEv.subtype : null,
    response_error: controlEv ? controlEv.error : null,
    status_after: statusAfter(w, task),
  };
}

// One `stop_task` per running task, bounded together with the pause's own interrupt — the caller passes
// the same `boundMs` and starts its clock at the same instant. `not_supported` or any other error
// response is recorded in the result, never thrown; the park proceeds regardless.
async function stopTasks(w, { boundMs }) {
  const running = runningTasks(w);
  if (!running.length) return [];
  const t0 = Date.now();
  return Promise.all(running.map((t) => stopOne(w, t, boundMs, t0)));
}

module.exports = { TERMINAL_TASK_STATUSES, BG_MAX_MS, ended, noteBgTask, runningTasks, bgRunning, bgFact, syncRow, stopTasks };
