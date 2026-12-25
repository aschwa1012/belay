'use strict';
// stall-remind.cjs — the stall wake's reminders: while a run stays stalled on an unchanged state the orchestrator is told again, at 2, 4, 8, 16, 32 and 64
// minutes of quiet and then every hour (the first, at 120 s, is the time wake itself, stall-wake.cjs). They never stop: after a usage limit failed the
// orchestrator's turn, the next one is what wakes the run again. The reminder's index and the quiet span come from
// store facts and the clock: the span runs from the newest write among the run's task, step and integration rows (`quietSince`), so any watcher over the same rows
// at the same time computes the same index, and its id (the wake's worker id carries `:r<index>`) is the same, whoever computes it. A worker row's
// write time is left out (a row rewritten for another reason would restart the span and repeat an id the mod has delivered); its last stream event counts.

const SM = require('./stall-moving.cjs');
const { isMidTurn } = require('./wake.cjs');
const { byOperatorCommand } = require('../core/operator-pause-holds.cjs');

const MARKS = [2, 4, 8, 16, 32, 64].map((m) => m * 60000); // quiet spans of the wakes; after the last, one every EVERY
const EVERY = 60 * 60000; // also about the longest a run sits idle after its usage limit has reset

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
const holdersOf = (snap) => new Set((snap.tasks || []).filter((t) => t.run_id === snap.runId && t.state === 'assigned' && t.lease && t.lease.holder_role === 'worker').map((t) => t.lease.holder));
function quietSince(snap, workers, awake = null) {
  const runId = snap.runId, at = [];
  const holders = holdersOf(snap);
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

// How many turns each worker at the run's work has ended. A turn that ends without a hand-back (a usage limit cut it, say) writes none of the rows the stall is told
// apart by, so without this a later stall is taken for the first: its reminders wait for a slot the first one did not reach, under ids the mod has delivered.
const turnsOf = (snap, workers) => { const holders = holdersOf(snap); return workers.filter((w) => w.run_id === snap.runId && holders.has(w.id)).map((w) => `${w.id}:${Number(w.turns) || 0}`).sort().join(','); };
// The last slot sent, as a later stall on the same rows counts it: its next reminder comes at the last of MARKS at the latest, and no sooner than before. Not from the
// start again: an orchestrator that asks the worker at each wake and gets a turn with no hand-back would be woken every few minutes for ever.
const laterStall = (idx) => Math.min(idx, MARKS.length - 2);

// Whether all a stall waits on is a pause the operator's own command made (`belay pause <worker>`): the first wake says so, and a reminder has nothing to add until the
// operator resumes. `st`, `halts`: the watcher's readings (stall-wake.cjs). An open task counts as waiting on the pause when a task it depends on, through any
// chain, is held by that pause and all its other dependencies are held so too or done: one that depends on a cancelled task as well can never start, and only the
// orchestrator can mend that. A budget's or the orchestrator's pause is not the operator's.
function operatorPauseOnly(st, halts, snap, workers) {
  if (halts.length || st.handed.length || st.unmerged.length || st.waiting.length || st.due.length || st.unknown.length) return false;
  if (!st.onPause.length && !st.paused.length) return false;
  const byId = new Map((snap.tasks || []).map((t) => [t.id, t]));
  const pauser = (id) => { const t = byId.get(id), w = t && t.lease && workers.find((x) => x.id === t.lease.holder); return w ? w.paused_by : null; };
  if (!st.onPause.every((x) => byOperatorCommand(pauser(x.id)))) return false;
  if (!st.paused.every((s) => byOperatorCommand((/\((\S+) paused its worker\)$/.exec(s) || [])[1]))) return false; // stall-quiet.cjs stallOf writes these words
  const held = new Set(st.onPause.map((x) => x.id));
  const behind = (t) => { const deps = t.depends_on || []; return deps.some((d) => held.has(d)) && deps.every((d) => held.has(d) || (byId.get(d) || {}).state === 'done'); };
  for (let grew = true; grew;) { grew = false; for (const t of byId.values()) if (!held.has(t.id) && behind(t)) { held.add(t.id); grew = true; } }
  return st.open.every((id) => held.has(id));
}

const minutes = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
// The reminder's head; the rest of the wake is the time wake's own text (same facts), so the byte cap is applied by the caller.
const head = (spanMs) => `belay: reminder, still stalled ${minutes(spanMs)} on the same state`;

module.exports = { indexOf, quietSince, turnsOf, laterStall, operatorPauseOnly, head, MARKS, EVERY };
