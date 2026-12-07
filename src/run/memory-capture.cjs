'use strict';
// memory-capture.cjs — what a turn's memory jobs need from the turn itself: its numbers, read at its turn_end (ADR 0041 decision 7).
// turn-record.cjs calls `plan` and `finish` on the worker's own memoryQueue. Every entry point reads its lever first and returns
// before doing any work when the levers are off, so a run at the defaults reads nothing and records nothing.

const closed = (ctx) => !!(ctx.shutdownFlags && ctx.shutdownFlags.closed);
const noteError = (w, where, e) => { w.lastError = { where, code: e && e.code, message: e && e.message }; };

// The levers that give a turn's end any job: the usage ledger's row, and (notes) a review task's verdicts applied when it ends.
const jobLevers = (lv) => !!(lv && (lv.cost_ledger || lv.notes));

// The turn's own numbers, read at its turn_end. The queued work runs later, after this turn's memory store (an
// embed: about 0.5 s, seconds on an owner's first turn), by which time a later turn_end may have moved every
// counter on the record; whatever the jobs say about this turn comes from here.
function snapshotOf(w, e) {
  return {
    turn: w.turns, usage: w.lastTurnUsage || null, cost: w.costUsd, costBase: w.costBase || 0, pid: w.pid, substrate: w.substrate,
    model: w.initModel || w.model || null, taskId: w.taskId || null, workerId: w.id, since: w.turnSince || 0, until: w.lastTurnEndAt || 0, // the turn's window, for the task its lease names
    finalText: (e && e.text) || w.lastAssistantText || '',
  };
}

// What the turn's queued work needs, decided synchronously at turn end: null when every lever that has a job is off.
// `snap` is the turn's numbers as they stood when it ended.
function plan(w, e, ctx) {
  const lv = ctx.memoryLevers;
  if (!jobLevers(lv)) return null;
  return { levers: lv, snap: snapshotOf(w, e) };
}

// Once shutdown has closed the flag, no write is sent: the owner may already be gone, and a write would elect
// a new one in this process (turn-record.cjs). The drop is named on the record.
function shutDown(w, ctx, state) {
  if (!closed(ctx)) return false;
  w.lastError = { where: 'after-shutdown', state };
  return true;
}

// Runs a paired write and tracks it, so shutdown can wait for it to land before the owner goes. `fn` is called
// at once, in the same tick as the ownerGone check, so a write that passed the check is always in the set.
function pairedWrite(ctx, fn) {
  const p = (async () => fn())();
  const flags = ctx.shutdownFlags;
  if (flags) {
    const set = flags.paired || (flags.paired = new Set());
    const rm = () => set.delete(p);
    set.add(p);
    p.then(rm, rm);
  }
  return p;
}

// The jobs that follow a turn (usage, the notes' review) belong to memory-jobs.cjs; this only calls it, lever-gated, on the same
// queue. `ctx.modules.jobs` lets a test inject it.
async function afterTurn(w, ctx, p, extra) {
  if (!jobLevers(p.levers)) return;
  try {
    const mod = (ctx.modules && ctx.modules.jobs) || require('./memory-jobs.cjs');
    await mod.afterTurn(w, ctx, { ...extra, snap: p.snap });
  } catch (err) {
    noteError(w, 'memory.afterTurn', err);
  }
}

// The whole after-turn memory work for a planned turn.
async function finish(w, e, ctx, p, extra) {
  if (shutDown(w, ctx, 'turn-memory')) return;
  await afterTurn(w, ctx, p, extra);
}

module.exports = { pairedWrite, plan, finish, snapshotOf };
