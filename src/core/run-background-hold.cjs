'use strict';
// run-background-hold.cjs — run.setBackgroundHold: the headless run is held open only by background work of its orchestrator, as a fact on
// the run row (`background_hold`, JSON { since, until, until_by, count, tasks: [{ task_id, description }] }; null when it is not).
// Written only by the run process (operator role) when the hold begins, changes and ends; `belay status` reads the row and starts nothing.
// `until` is when the close stops waiting for this work: `task_age` (belay's bound on the age of the work) or `timeout_ms` (the run's own).

const MAX_TASKS = 5;
const MAX_TEXT = 80;
const UNTIL_BY = ['task_age', 'timeout_ms'];

// The orchestrator's words (or its raw command line) are shown as data: one short line of printable text.
const oneLine = (s) => {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const chars = [...t];
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT - 3).join('')}...` : t || null;
};

function shape(hold) {
  const { err } = require('./errors.cjs');
  if (hold === null) return null;
  if (!hold || typeof hold !== 'object' || !Array.isArray(hold.tasks) || !hold.tasks.length) throw err('E_ARGS', 'run.setBackgroundHold needs hold: null or an object with the tasks it waits for', { field: 'hold' });
  if (!Number.isSafeInteger(hold.since) || !Number.isSafeInteger(hold.until)) throw err('E_ARGS', 'run.setBackgroundHold needs since and until in epoch milliseconds', { field: 'hold' });
  if (!UNTIL_BY.includes(hold.until_by)) throw err('E_ARGS', `run.setBackgroundHold until_by must be one of ${UNTIL_BY.join(', ')}`, { field: 'hold' });
  return {
    since: hold.since, until: hold.until, until_by: hold.until_by, count: hold.tasks.length,
    tasks: hold.tasks.slice(0, MAX_TASKS).map((t) => ({ task_id: oneLine(String((t && t.task_id) || '')), description: t && typeof t.description === 'string' ? oneLine(require('./redact.cjs').redact(t.description).text) : null })), // redacted whole, then cut: a cut token would not be recognised
  };
}

async function setBackgroundHold(E, caller, args) {
  const rows = require('./rows.cjs');
  const { err } = require('./errors.cjs');
  const hold = shape(args.hold);
  const prev = rows.current(E.store, 'run', caller.run_id);
  if (!prev) throw err('E_NOT_FOUND', `no run row exists for ${caller.run_id}`, { run_id: caller.run_id });
  if (prev.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended`, { run_id: caller.run_id, ended_at: prev.ended_at });
  const row = require('./methods-run.cjs').appendRunRow(E, { ...prev, background_hold: hold }, E.writtenBy(caller));
  E.noteWrite();
  return row;
}

// The one line `belay status` prints.
function line(h) {
  const first = h.tasks[0] || {};
  const what = `${first.description || first.task_id}${h.count > 1 ? ` and ${h.count - 1} more` : ''}`;
  const why = h.until_by === 'timeout_ms' ? "the run's timeout_ms" : `30 minutes after ${h.count > 1 ? 'the newest of it' : 'it'} started`;
  return `held open by the orchestrator's background work (${what}) since ${new Date(h.since).toISOString()}; belay stops waiting at ${new Date(h.until).toISOString()} (${why})`;
}

module.exports = { setBackgroundHold, line };
