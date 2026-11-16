'use strict';
// stall-remind.cjs — the stall wake's reminders: while a run stays stalled on an unchanged state the orchestrator is told again, at 2, 4, 8 and 16 minutes
// of quiet and then every 30 minutes (the first, at 120 s, is the time wake itself, stall-wake.cjs). The reminder's index and the quiet span come from
// store facts and the clock: the span runs from the newest write among the run's task, step and integration rows (`quietSince`), so any watcher over the same rows
// at the same time computes the same index, and its id (the wake's worker id carries `:r<index>`) is the same, whoever computes it. Worker rows are left
// out: the orchestrator's own turn after a wake rewrites its row and would restart the span and repeat an id the mod has delivered.

const MARKS = [120000, 240000, 480000, 960000]; // quiet spans of the wakes; after the last, one every EVERY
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
function quietSince(snap) {
  const runId = snap.runId, at = [];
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
