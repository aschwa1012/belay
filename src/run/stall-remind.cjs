'use strict';
// stall-remind.cjs — the stall wake's reminders: while a run stays stalled on an unchanged state the orchestrator is told again, at 2, 4, 8 and 16 minutes
// of quiet and then every 30 minutes (the first, at 120 s, is the time wake itself, stall-wake.cjs). The reminder's index and the quiet span come from
// store facts and the clock: the span runs from the newest write among the run's task, step and integration rows (`quietSince`), so any watcher over the same rows
// at the same time computes the same index, and its id (the wake's worker id carries `:r<index>`) is the same, whoever computes it. A worker row's
// write time is left out (a row rewritten for another reason would restart the span and repeat an id the mod has delivered); its last stream event counts.

const SM = require('./stall-moving.cjs');
const { isMidTurn } = require('./wake.cjs');

const MARKS =[120000, 240000, 480000, 960000]; // quiet spans of the wakes; after the last, one every EVERY
const EVERY = 30 * 60000;

// -> the index of the schedule slot a quiet span has reached: -1 before the first wake, 0 the time wake, 1.. the reminders.
function indexOf(spanMs) {
  if (!(spanMs >= MARKS[0])) return -1;
  let k = 0;
  while (k + 1 < MARKS.length && spanMs >= MARKS[k + 1]) k += 1;
  return k + 1 < MARKS.length ? k : MARKS.length - 1 + Math.floor((spanMs - MARKS[MARKS.length - 1]) / EVERY);
}

const waiting = (s) => s.outcome === 'started' || (s.outcome === 'skipped' && /^E_NOT_NOW/.test(String(s.error || '')));
const num = (v) => (v == null || v === '' ? NaN : Number(v));
// The newest write among the run's task, step and integration rows (ms), or null when the rows carry none.
// With `workers` (the poll's worker rows), the moment a worker stopped counting as moving counts too, so a stall that begins with no row write (a worker
// gone silent, a turn ended with no hand-back) is counted from there and not from the last row write before it:
//   between turns  its last stream event (`last_event_at`): the turn's end;
//   mid-turn       its last stream event plus the bound stall-moving.cjs counts it as moving for (the run's silent_after_ms, twenty minutes or more for
//                  Codex). The row's `silent_since` is that last event's own time (silent-worker.cjs), not when the silence was detected, and is used
//                  when set: the row's `last_event_at` is refreshed only about once a minute and may trail it.
// Stream facts the run manager writes and the run's lever, never the row's `written_at`. Only a worker that holds a worker lease on an assigned task
// of the run counts (the worker table has no role column, so the lease is what tells a worker at the run's work from any other row), in any state
// that keeps a lease: `running`, its process alive or gone; `idle`, a Codex worker between turns; `stopped`, since a stop keeps the lease and writes
// no task row. A row whose process is gone is not mid-turn (wake.cjs isMidTurn), so it counts from its last event with no bound added; and since
// a process that has ended emits nothing, a `stopped` row or a `running` one with its process gone counts that event only up to the row's own
// `written_at` (never past it, and not at all without one): a last event that keeps advancing on such a row cannot hold the reminders back.
function quietSince(snap, workers, awake = null) {
  const runId = snap.runId, at = [];
  const holders = new Set((snap.tasks || []).filter((t) => t.run_id === runId && t.state === 'assigned' && t.lease && t.lease.holder_role === 'worker').map((t) => t.lease.holder));
  const silentMs = SM.ctxOf(snap).silentMs;
  const gone = (w) => w.state === 'stopped' || (w.state === 'running' && w.pid_alive === false);
  const plus = (from, ms) => (awake ? awake.afterAwake(from, ms) : from + ms); // the bound is awake time: a sleep inside it does not count toward it (awake-clock.cjs)
  const stopped = (w) => (isMidTurn(w) ? plus(num(w.silent_since != null ? w.silent_since : w.last_event_at), SM.silentBound(w, silentMs)) : gone(w) ? Math.min(num(w.last_event_at), num(w.written_at)) : num(w.last_event_at));
  const live = (w) => w.state === 'running' || w.state === 'idle' || w.state === 'stopped';
  for (const w of workers || []) if (w.run_id === runId && live(w) && holders.has(w.id)) at.push(stopped(w));
  for (const t of snap.tasks || []) if (t.run_id === runId) at.push(num(t.written_at));
  for (const s of snap.steps || []) if (s.run_id === runId && !waiting(s)) at.push(num(s.at), num(s.finished_at)); // a step the fingerprint counts as waiting is retaken every pass with a new `at`: not a write that moves the run
  for (const i of snap.integrations || []) if (i.run_id === undefined || i.run_id === runId) at.push(num(i.written_at));
  const ok = at.filter(Number.isFinite);
  return ok.length ? Math.max(...ok) : null;
}

const minutes = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
// The reminder's head; the rest of the wake is the time wake's own text (same facts), so the byte cap is applied by the caller.
const head = (spanMs) => `belay: reminder, still stalled ${minutes(spanMs)} on the same state`;

module.exports = { indexOf, quietSince, head, MARKS, EVERY };
