'use strict';
// memory-jobs.cjs — the memory work that follows a turn and the work that closes a run (ADR 0041 decisions
// 5 and 6): usage rows from the turn's own numbers, and the notes' review of a task that ended.
// Every entry point reads the lever first and returns before it touches the core when the lever is off, so a run with the levers at
// their defaults makes no call here. Whatever runs is queued on the worker's existing `memoryQueue` and never awaited on the turn path
// (a ledger run's usage row starts ahead of that queue, usage-early.cjs). A failed write is a `memory_event` with ok 0 and the code,
// never silence and never a silent retry.

const { defaultLevers } = require('./memory-levers.cjs');
const { sentUnknown, tokensOf } = require('./usage-write-helpers.cjs');

const RUN_END_BOUND_MS = 5000; // atRunEnd's whole budget, the give-up record included
const GIVE_UP_MS = 500;
const LIST_MAX = 500; // memory.list's page bound
const ENDED_TASK = new Set(['released', 'done', 'cancelled']); // cancelled: ADR 0058, task.cancel
const NEW_PROCESS = 'delta-of-cumulative (new process)';

const codeOf = (e) => (e && typeof e.code === 'string' && e.code.startsWith('E_') ? e.code : 'E_INTERNAL');
const note = (w, where, e) => { if (w) w.lastError = { where, code: e && e.code, message: e && e.message }; };
const closed = (ctx) => !!(ctx.shutdownFlags && ctx.shutdownFlags.closed);
const ownerGone = (ctx) => !!(ctx.shutdownFlags && ctx.shutdownFlags.ownerGone);
const anyJob = (lv) => lv.cost_ledger || !!lv.notes; // notes: the notes' review

// Per-manager bookkeeping: what this manager has already done, so a second trigger does no second write.
const STATE = new WeakMap();
function stateOf(ctx) {
  let s = STATE.get(ctx);
  if (!s) {
    s = { inflight: new Map(), promoteDone: new Set(), reviewSeen: new Set() };
    STATE.set(ctx, s);
  }
  return s;
}
// One in-flight promise per key: a second caller shares the first's outcome instead of racing it.
function once(s, key, fn) {
  if (s.inflight.has(key)) return s.inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => s.inflight.delete(key));
  s.inflight.set(key, p);
  return p;
}

// ctx.memoryLevers is handed in by the manager's creator (the adapter's attach row) or set by memory-preface's
// `levers`; a caller that reaches here with neither asks it to read.
async function leversOf(ctx, w) {
  if (ctx.memoryLevers) return ctx.memoryLevers;
  try { return await require('./memory-preface.cjs').levers(ctx, w); } catch (e) { note(w, 'memory.levers', e); return defaultLevers(); }
}

// J: the job context. `gate.aborted` is set when atRunEnd gives up, so a step that has not started never does.
// `turnPath` marks a turn's jobs: once shutdown has closed the flag they send nothing, because the owner may already be gone and a write would
// elect a new one in this process. The run-end jobs run after the flag is closed and before the owner stops (lifecycle.cjs), so they are not gated.
function jobCtx(ctx, lv, w, gate, turnPath = false) { return { ctx, core: ctx.core, lv, w, gate: gate || { aborted: false }, s: stateOf(ctx), turnPath }; }
const SHUT = 'E_SHUTDOWN';
// `paired` is the receipt of a row already sent: it waits for the owner going, not the closed flag.
async function call(J, fn, paired = false) {
  if (J.gate.aborted) throw Object.assign(new Error('the run-end note jobs gave up'), { code: 'E_TIMEOUT' });
  if (J.turnPath && (paired ? ownerGone(J.ctx) : closed(J.ctx))) throw Object.assign(new Error('the run manager has shut down, so the write was not sent'), { code: SHUT });
  return paired && J.turnPath ? pairedWrite(J.ctx, fn) : fn();
}
// A receipt. Returns the event row or null; a failure to write the receipt is named on the worker.
async function event(J, fields, paired = false) {
  try { return await call(J, () => J.core.memory.recordEvent({ ...fields }), paired); } catch (e) {
    if (J.w) J.w.lastError = e && e.code === SHUT ? { where: 'after-shutdown', state: 'turn-memory-jobs' } : { where: 'memory.recordEvent', code: e && e.code, message: e && e.message };
    return null;
  }
}
const failure = (J, kind, fields, e, paired = false) => event(J, { kind, ok: false, code: codeOf(e), message: String((e && e.message) || e).slice(0, 300), ...fields }, paired);

// ---- usage (ADR 0041 decision 6) -------------------------------------------------------------------------
// The turn's numbers are the snapshot memory-capture.cjs's `plan` took at the turn_end itself: this job runs
// after the turn's memory store, by which time a later turn_end may have moved the worker's counters. Claude
// Code's cost is cumulative per process, so the row carries the delta from the previous row of the same
// process; a new process (or a counter that went down) restarts from zero.
const { snapshotOf, pairedWrite } = require('./memory-capture.cjs');
// The ledger's state for a worker. An adopted worker starts from the cost and turn its row recorded: the ledger holds those already.
const jobsOf = (w) => w.memoryJobs || (w.memoryJobs = w.adoptedLedger
  ? { pid: null, lastCost: w.adoptedLedger.cost, seen: true, lastTurn: w.adoptedLedger.turns }
  : { pid: null, lastCost: 0, seen: false, lastTurn: 0 });
// snap.cost is the row's reported total: the cost base plus this process's total, so it only goes up across a --resume (a resume starts from the total saved at
// the last graceful exit and the row adds only the new spend, cost-carry.cjs) and across a fresh session. A lower figure is a counter that restarted.
function costOf(w, snap) {
  if (snap.substrate !== 'claude-code' || typeof snap.cost !== 'number' || !Number.isFinite(snap.cost)) return { cost_usd: null, cost_basis: 'none' };
  const t = jobsOf(w);
  const fresh = !t.seen && snap.turn > 1; // a first row seen late (not adopted) means the counter was not watched from zero
  const reset = fresh || snap.cost < t.lastCost;
  const base = reset ? (fresh ? 0 : snap.costBase || 0) : t.lastCost; // a restarted counter is the session's own total: the row's figure holds the earlier sessions' cost (cost_base) too
  const cost_basis = reset && (t.seen || snap.turn > 1) ? NEW_PROCESS : 'delta-of-cumulative';
  return { cost_usd: Math.max(0, snap.cost - base), cost_basis, advance: () => { t.pid = snap.pid; t.lastCost = snap.cost; t.seen = true; } };
}
async function usageJob(J, snap) {
  const w = J.w;
  const t = jobsOf(w);
  if (snap.turn <= t.lastTurn || snap.turn === t.tried) return; t.tried = snap.turn; // one attempt and one row per turn, never a silent retry
  const c = costOf(w, snap);
  let sent = false;
  try {
    await call(J, () => { sent = true; return J.core.usage.record({
      worker_id: snap.workerId, ...(snap.until ? { turn_window: { since: snap.since || 0, until: snap.until }, at: snap.until } : { task_id: snap.taskId || undefined }), turn: snap.turn, substrate: snap.substrate, // the task is the lease the worker held at the turn's end (core)
      model: snap.model || undefined, ...tokensOf(snap), cost_usd: c.cost_usd, cost_basis: c.cost_basis,
    }); });
    t.lastTurn = snap.turn;
    if (c.advance) c.advance();
  } catch (e) {
    // A write lost after it was sent may have committed (ADR 0033): it is not re-run, and the next row's delta starts after this turn, so the
    // turn's dollars are not counted again. A write known not to have been sent keeps its base, and its dollars fold into the next row.
    const unknown = sent && sentUnknown(e);
    if (unknown) { t.lastTurn = snap.turn; if (c.advance) c.advance(); }
    await failure(J, 'usage', { worker_id: snap.workerId, task_id: snap.taskId || undefined, message: `usage row for turn ${snap.turn} ${unknown ? 'outcome unknown (sent, not re-sent)' : 'not written'}: ${(e && e.message) || e}`.slice(0, 300) }, e, sent);
  }
}

// ---- what reaches the project (ADR 0044 decision 2) -----------------------------------------------------
// A worker's own rows move there when its task ends: `memory.promote` changes the namespace and keeps the id, and core decides which
// rows qualify and records each move. This only names the candidates: the task's rows in the run, by this worker.
// No lever reaches this any more (project_writes was removed); it goes with memory.promote.
async function ensurePromote(J, taskId, workerId) {
  const { s } = J;
  const key = `${taskId}|${workerId}`;
  if (!workerId || s.promoteDone.has(key)) return null;
  return once(s, 'promote:' + key, async () => {
    if (s.promoteDone.has(key)) return null;
    let sent = false;
    try {
      const got = await call(J, () => J.core.memory.list({ filter: { task_id: taskId, written_by: `worker:${workerId}` }, view: 'index', order: 'newest', limit: LIST_MAX }));
      const ids = ((got && got.rows) || []).map((r) => r.id);
      s.promoteDone.add(key);
      if (!ids.length) return null;
      return await call(J, () => { sent = true; return J.core.memory.promote({ ids, to: 'project', task_id: taskId, worker_id: workerId }); });
    } catch (e) {
      s.promoteDone.add(key);
      await failure(J, 'project_write', { worker_id: workerId, task_id: taskId, key: `promote:${taskId}|${workerId}` }, e, sent);
      return null;
    }
  });
}

// ---- entry points ---------------------------------------------------------------------------------------
// Queues this turn's jobs on the worker's memory queue and returns at once. `snap` is the turn's numbers as they
// stood at its turn_end (memory-capture.cjs `plan`), read from the record only by a caller that has none.
function afterTurn(w, ctx, { snap: given = null } = {}) {
  if (closed(ctx)) { w.lastError = { where: 'after-shutdown', state: 'turn-memory-jobs' }; return; }
  if (ctx.memoryLevers && !anyJob(ctx.memoryLevers)) return;
  const snap = given || snapshotOf(w);
  w.memoryQueue = (w.memoryQueue || Promise.resolve()).then(async () => {
    if (closed(ctx)) { w.lastError = { where: 'after-shutdown', state: 'turn-memory-jobs' }; return; }
    try {
      const lv = await leversOf(ctx, w);
      if (!anyJob(lv)) return;
      const J = jobCtx(ctx, lv, w, null, true);
      if (lv.cost_ledger) await usageJob(J, snap);
      const s = J.s;
      // A review task's verdicts are applied when it ends.
      if (!snap.taskId || !lv.notes || s.reviewSeen.has(snap.taskId)) return;
      const task = await call(J, () => J.core.task.get({ task_id: snap.taskId }));
      if (!task || !ENDED_TASK.has(task.state)) return;
      s.reviewSeen.add(snap.taskId);
      // onTaskEnded registers a review task's application synchronously, so the run's close drain sees it (note-review.cjs). A turn that reaches here after the close drops it; the run's sweep applies it.
      if (closed(ctx) || (ctx.shutdownFlags && ctx.shutdownFlags.closing)) note(w, 'after-shutdown', { code: SHUT, message: 'the close began before the note review was decided on; its hand-back stays for the run-end sweep' });
      else void require('./note-review.cjs').onTaskEnded(J, task).catch((e) => note(w, 'note-review', e));
    } catch (e) {
      note(w, 'memory-jobs.afterTurn', e);
    }
  });
}

// The run's end: the notes' review that could not finish while the run was open (a worker stopped or dead holding a task, a close that began
// first). Awaited by shutdown before the owner stops, so it bounds itself and never throws.
async function runEndWork(J, progress) {
  const { lv, core } = J;
  progress.stage = 'plan';
  const tasks = ((await call(J, () => core.task.list({}))) || {}).tasks || [];
  const workers = ((await call(J, () => core.worker.list({}))) || {}).workers || [];
  progress.planned = [];
  if (lv.notes) progress.planned.push('review:sweep');
  progress.done = new Set();
  if (lv.notes) { // the notes' review that could not finish while the run was open (store-only)
    progress.stage = 'review:sweep';
    await require('./note-review.cjs').sweep(J, tasks, workers);
    progress.done.add('review:sweep');
  }
}

function afterBound(ms, fn, box = {}) {
  let timer;
  const timeout = new Promise((res) => { timer = setTimeout(() => res('timeout'), ms); });
  return Promise.race([fn().then(() => 'done', (e) => { box.error = e; return 'error'; }), timeout]).finally(() => clearTimeout(timer));
}

// The run's end. Returns { outcome: 'off' | 'done' | 'error' | 'timeout', unfinished? } and sets ctx.runEndError
// on anything short of done. A run-end that does not finish leaves a `run:gave-up` event naming what did
// not run, so the loss is on the ledger, never silent.
async function atRunEnd(ctx) {
  try {
    const lv = await leversOf(ctx, null);
    if (!anyJob(lv)) return { outcome: 'off' };
    const total = Number.isInteger(ctx.runEndBoundMs) && ctx.runEndBoundMs > 0 ? ctx.runEndBoundMs : RUN_END_BOUND_MS; // the override is for tests
    const giveUpMs = Math.min(GIVE_UP_MS, Math.floor(total / 4));
    // `ctx.runEndGate` is the caller's: `belay run` sets `cut` on it when a fast close stops waiting for these jobs, which is
    // before it shuts the owner down. From then on no step starts and the give-up record is not written either, because a
    // write begun after the shutdown would elect a stray owner (invariant 2).
    const gate = ctx.runEndGate || { aborted: false };
    const J = jobCtx(ctx, lv, null, gate);
    const progress = { stage: 'start', planned: null, done: new Set() };
    const box = {};
    const outcome = await afterBound(total - giveUpMs, () => runEndWork(J, progress), box);
    if (outcome === 'done') return { outcome };
    gate.aborted = true; // no step that has not started will start
    const left = progress.planned ? progress.planned.filter((x) => !progress.done.has(x)) : ['plan'];
    const unfinished = left.length ? left : [progress.stage];
    const code = outcome === 'timeout' ? 'E_TIMEOUT' : codeOf(box.error);
    const why = outcome === 'timeout' ? `stopped after ${total - giveUpMs} ms` : `failed at ${progress.stage}: ${(box.error && box.error.message) || box.error}`;
    const record = jobCtx(ctx, lv, null, { aborted: false });
    if (!gate.cut) await afterBound(giveUpMs, () => event(record, { kind: 'wrapup', key: 'run:gave-up', ok: false, code, message: `run-end note jobs ${why}; not done: ${unfinished.join(', ')}`.slice(0, 600) }));
    ctx.runEndError = { where: 'memory-jobs.atRunEnd', code, message: outcome === 'timeout' ? 'gave up' : why, unfinished };
    return { outcome, unfinished };
  } catch (e) {
    ctx.runEndError = { where: 'memory-jobs.atRunEnd', code: codeOf(e), message: e && e.message };
    return { outcome: 'error' };
  }
}

// The run's end from `belay run`, after the orchestrator's adapter has closed (ADR 0043 decision 2). The adapter
// runs the same jobs in its own shutdown, but Claude Code ends its stdio server a few hundred ms after closing
// its stdin (measured at about 300 to 400 ms), so with any live worker that run is cut short. This one needs nothing but
// the store: it reads the run's task and worker rows, and `core` is the store `belay run` owns. Idempotent with a
// partial adapter-side run (the notes' review keeps its own record of what it applied). Never throws; returns { outcome, unfinished?, error? }.
async function runEndJobs({ core, runId, levers, boundMs = null, modules = null, gate = null }) {
  const ctx = { core, runId, memoryLevers: levers || defaultLevers(), runEndBoundMs: boundMs, modules, runEndGate: gate };
  const got = await atRunEnd(ctx);
  return ctx.runEndError ? { ...got, error: ctx.runEndError } : got;
}

module.exports = { usageJob, jobCtx, afterTurn, atRunEnd, runEndJobs, RUN_END_BOUND_MS, NEW_PROCESS, ENDED_TASK };
