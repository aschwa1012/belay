'use strict';
// stall-moving.cjs — what counts as "moving" for the time-based stall check (stall-quiet.cjs), and what is named when it is not. Every part is a process or
// clock fact with a live owner and an age bound (invariant 4), never a row that merely says work is under way:
//   a worker       moves the run while its pid is alive, it is mid-turn (wake.cjs isMidTurn) and its last stream event is younger than the run's silent threshold
//                  (silent_after_ms, silent-worker.cjs, default five minutes). A Codex worker has no stream between events: twenty minutes. The row's `last_event_at`
//                  is re-written about every minute while a turn runs (worker.cjs refreshRow), so this costs no read. No fact the poll has tells an open tool call
//                  and its age, so a tool call kept alive by tool_progress heartbeats is moving for as long as they last (a known gap, not closed here).
//   a task         assigned counts only through its holder being such a worker; a released task with no evaluation result only while its hand-back is younger than
//                  EVAL_GRACE_MS or a check is recorded as running (activity.cjs: the owner's file, stamped every 2 s, read only then) and not older than any check's budget.
//   a step         started (a first take) only while its claimant process is alive and the claim is younger than its bound; a merge row only while its owner is alive
//                  and it is younger than the bound. The bound of a step that runs the run's checks is row-facts UNPROVEN_MS (three times the 540 s a check run may
//                  take); any other step has no budget of its own here and gets ten minutes.
//   a step due     does not move anything: due and untaken past the threshold is named.
// Without a clock (`now` absent: a direct call of the pure readings) the age bounds are not applied; the stall watcher always has one.

const { pidAlive } = require('../core/lock.cjs');
const { isMidTurn } = require('./wake.cjs');

const SILENT_MS = 300000; // silent-worker.cjs DEFAULT_MS
const CODEX_MS = 20 * 60 * 1000;
const EVAL_GRACE_MS = 60000; // a hand-back's evaluation is started within this
const STEP_MS = 10 * 60 * 1000; // a step with no budget of its own
const CHECK_MS = 30 * 60 * 1000; // row-facts.cjs UNPROVEN_MS
const CHECK_STEPS = /integrate|checks|merge/;

const num = (v) => (v == null || v === '' ? NaN : Number(v));

// The reading's context: { now, silentMs, pidAlive, activity() -> the owner's running checks }, from the watcher's options and the snapshot's run row.
function ctxOf(snap, ctx = {}) {
  const run = snap && snap.run;
  const silentMs = run && Number.isSafeInteger(run.silent_after_ms) && run.silent_after_ms > 0 ? run.silent_after_ms : SILENT_MS;
  let act = null;
  const runIds = new Set(((snap && snap.tasks) || []).filter((t) => t.run_id === snap.runId).map((t) => t.id)); // a check of another run in the shared owner moves nothing here
  return { runIds, now: ctx.now, age: (from) => (ctx.awake ? ctx.awake.awakeMs(from, ctx.now) : ctx.now - from), silentMs, pidAlive: ctx.pidAlive || pidAlive, activity: () => (act || (act = typeof ctx.activity === 'function' ? (ctx.activity() || []) : [])) }; // age: awake time since `from`, the host's sleep left out (awake-clock.cjs)
}

// How long after its last stream event a mid-turn worker still counts as moving. Codex writes no event inside a command: twenty minutes, or the run's lever when that is longer.
// A worker between turns whose background command runs (row `bg_running`) has no stream to speak of: it counts as moving for as long as that command may run.
const silentBound = (w, silentMs) => (w.substrate === 'codex' ? Math.max(CODEX_MS, silentMs) : w.bg_running === 1 && w.mid_turn !== 1 ? require('./background.cjs').BG_MAX_MS : silentMs);
function workerMoves(w, c) {
  if (!isMidTurn(w) || w.silent_since != null) return false;
  if (c.now === undefined) return true;
  const last = [num(w.last_event_at), num(w.started_at), num(w.written_at)].find(Number.isFinite);
  return last !== undefined && c.age(last) < silentBound(w, c.silentMs);
}

function evalMoves(t, c) {
  if (c.now === undefined) return true;
  const at = num(t.handoff && t.handoff.at);
  if (!Number.isFinite(at) || c.age(at) < EVAL_GRACE_MS) return true;
  return c.activity().some((i) => (i.kind === 'evaluation_check' || i.kind === 'integration_check') && (Number.isFinite(i.since) ? c.age(i.since) : i.ms) < CHECK_MS && Array.isArray(i.task_ids) && i.task_ids.some((id) => c.runIds.has(id)));
}

const stepBound = (s) => (CHECK_STEPS.test(String(s.step)) ? CHECK_MS : STEP_MS);
// A merge the plan makes may run its commands for the sum of their own timeouts, longer than CHECK_MS: while the owner records one of its checks as running
// (the activity file, stamped every 2 s, so the owner is alive and the check is running now), the merge and the step that made it move, for as long as
// that command is within its own timeout (carried on the item; the kill follows it within KILL_SLACK_MS). An item with no timeout is bound by CHECK_MS.
const KILL_SLACK_MS = 60000;
const checkBound = (i) => (Number.isFinite(i.timeout_ms) && i.timeout_ms > 0 ? i.timeout_ms + KILL_SLACK_MS : CHECK_MS);
const checkRuns = (c, ok) => c.activity().some((i) => i.kind === 'integration_check' && (Number.isFinite(i.since) ? c.age(i.since) : i.ms) < checkBound(i) && ok(i));
function stepMoves(s, c) {
  if (!s.claimant_pid || !c.pidAlive(Number(s.claimant_pid))) return false; // a claim with no live claimant is a dead one's
  return c.now === undefined || (Number.isFinite(num(s.at)) && c.age(num(s.at)) < stepBound(s)) || (CHECK_STEPS.test(String(s.step)) && checkRuns(c, (i) => Array.isArray(i.task_ids) && i.task_ids.some((id) => c.runIds.has(id))));
}
function mergeMoves(i, c) {
  if (i.owner_pid != null && !c.pidAlive(Number(i.owner_pid))) return false;
  const at = [num(i.written_at), num(i.at)].find(Number.isFinite);
  return c.now === undefined || at === undefined || c.age(at) < CHECK_MS || checkRuns(c, (a) => a.integration_id === i.id);
}

// What is left of "moving" once nothing moves, named for the wake: the tasks and rows no other reading explains.
// `q`: quietOf's rows; `blocked`: stall-quiet blockedBy. -> { unknown, onPause, due }, each [{ id (the task, or null), text }] (ids whole).
function leftOf(q, snap, blocked) {
  const runId = snap.runId, workers = q.workers || [];
  const holder = (t) => (t.lease && t.lease.holder) || null;
  const listed = (w) => q.waiting.some((d) => d.step === w.step && d.task_id === w.task); // only a wait the wake lists exempts its holder
  const holders = new Set(q.trees.concat(q.busy).filter(listed).map((w) => w.holder).filter(Boolean));
  const unknown = [], onPause = [];
  for (const t of q.own) {
    if (blocked(t)) continue;
    if (t.state === 'assigned') {
      if (holders.has(holder(t))) continue; // a step waits on that holder: the wait names it
      const w = workers.find((x) => x.id === holder(t));
      if (w && w.paused_at != null) onPause.push({ id: t.id, text: `${t.id} (${w.id} paused${w.paused_by ? ` by ${w.paused_by}` : ''})` });
      else unknown.push({ id: t.id, text: `${t.id} (assigned to ${holder(t) || 'nobody'}${w ? `, ${w.state}` : ', not in the worker list'})` });
    } else if (t.state === 'released' && require('./policy-carried.cjs').evalPending(t)) unknown.push({ id: t.id, text: `${t.id} (released, no evaluation result)` });
  }
  for (const s of snap.steps || []) if (s.run_id === runId && s.outcome === 'started' && !q.waiting.some((d) => d.step === s.step && d.task_id === s.task_id)) unknown.push({ id: s.task_id || null, text: `step ${s.step}${s.task_id ? ` ${s.task_id}` : ''} (claimed, claimant gone or past its bound)` });
  for (const i of snap.integrations || []) if (i.state === 'merging' && !i.stale && (i.run_id === undefined || i.run_id === runId)) unknown.push({ id: null, text: `merge ${i.id} (owner gone or past its bound)` });
  return { unknown, onPause, due: q.due.map((d) => ({ id: d.task_id, text: `${d.step} ${d.task_id}` })) };
}

module.exports = { ctxOf, workerMoves, silentBound, evalMoves, stepMoves, mergeMoves, leftOf, SILENT_MS, EVAL_GRACE_MS, STEP_MS, CHECK_MS, CODEX_MS };
