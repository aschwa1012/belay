'use strict';
// silent-wake.cjs — ADR 0074 amendment 17. The wake for a silent worker (silent-worker.cjs): an exception-class wake like a death, once per
// silence. Facts only, in the wake cap: the worker, its task, how long it has been silent, its last event's kind and time, and what
// established it. Never a worker's words. It names no action: what to do with a silent worker (a restart, a stop, waiting) is the
// orchestrator's, and under a plan belay has already taken the one restart the plan allows (policy-silent.cjs) before this goes out.

// A row's `silent_since` as a number, or null: a null column is not a time (Number(null) is 0).
const sinceOf = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

const WAKE_TEXT_MAX = 221; // release-eval.cjs WAKE_TEXT_MAX; the mod's text budget less the plugin name
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const clean = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);

function duration(ms) {
  const s = Math.max(0, Math.round(Number(ms) / 1000));
  return s >= 120 ? `${Math.floor(s / 60)} min` : `${s} s`;
}
const clock = (at) => (Number.isFinite(at) ? `${new Date(at).toISOString().slice(11, 19)}Z` : null);

// How the plan's own restart went, when it was tried (set by policy-silent.cjs holdSilent): the wake says so before the orchestrator asks.
const RESTART = { failed: ' The plan tried a restart and it did not hold.', again: ' belay restarted it once and it is silent again.' };

// The text, shortest variant last: the whole sentence, then without the time of the last event, then without what established it.
function textOf(ev) {
  const who = `worker ${clean(ev.worker_id, 48)}${ev.task_id ? ` (task ${clean(ev.task_id, 48)})` : ''}`;
  const dur = duration(ev.silent_ms);
  const kind = clean(ev.silent_kind, 40) || 'unknown';
  const at = clock(Number(ev.silent_since));
  const tail = RESTART[ev.restart] || '';
  const variants = [
    `belay: ${who} is silent: no stream event for ${dur}, since ${at || 'an unknown time'} (last: ${kind}), no tool call open, pid alive; established by the run manager's stream.${tail}`,
    `belay: ${who} is silent: no stream event for ${dur}, since ${at || 'an unknown time'} (last: ${kind}), no tool call open, pid alive.${tail}`,
    `belay: ${who} is silent ${dur}: last event ${kind}, no tool call open, pid alive.${tail}`,
    `belay: ${who} is silent ${dur}, no tool call open.`,
  ];
  return variants.find((v) => bytes(v) <= WAKE_TEXT_MAX) || require('./review-wake.cjs').cut(variants[variants.length - 1], WAKE_TEXT_MAX);
}

// The event for one worker row's new silence (wake.cjs diffWorkers): the row's own columns and the wall clock at derivation.
function eventOf(row, wallNow) {
  const since = Number(row.silent_since);
  const lastAt = sinceOf(row.last_event_at);
  return {
    worker_id: row.id, event: 'silent', turn: row.turns || 0, seq: row.seq, task_id: row.task_id || null,
    silent_since: since, silent_ms: Math.max(0, wallNow - since), silent_kind: row.silent_kind || null, last_event_at: lastAt,
    life: `${Number.isInteger(row.pid) ? row.pid : 0}:${row.pid_created == null ? 0 : row.pid_created}`,
    established_by: `worker row silent_since ${since}: the run manager's own stream shows pid ${Number.isInteger(row.pid) ? row.pid : '?'} alive, a model reply owed, no tool call open and no event since; last event ${row.silent_kind || 'unknown'}`,
  };
}

module.exports = { textOf, eventOf, duration, sinceOf, WAKE_TEXT_MAX };
