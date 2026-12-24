'use strict';
// wake-record.cjs — the run receipt's entry for one wake written to the orchestrator (orchestrator.cjs writeWake): what the wake was
// and what established it. Moved out of orchestrator.cjs unchanged, to keep that file under its line budget.

const { exceptionOf } = require('./policy-wakes.cjs');

const establishedBy = (ev) => (ev.established_by ? ev.established_by : ev.event === 'policy_digest' ? `policy.list; digest d${ev.digest_n}` : ev.event === 'time_bound' ? `the run's timeout clock: ${ev.left_ms} ms of ${ev.total_ms} left` : ev.event === 'policy_done' ? `task.list, integration.list, policy.list: implementation done at ${ev.key}` : ev.event === 'note_refuted' || ev.event === 'scrub_alarm' ? `${ev.event} receipt seq ${ev.seq}` : ev.event === 'budget_pause' ? 'the budget guard' : ev.event === 'instructions_changed' ? `task ${ev.task_id} results.instruction_files` : ev.event === 'evaluated' ? `task ${ev.task_id} results at ${ev.seq}` : ev.event === 'pre_close' ? 'task.worktreeSweep dry run' : `worker.list row seq ${ev.seq} for the run`);

// `idle` is read by the caller at the instant of the write (5b), never a stale snapshot.
function wakeRecord(ev, text, atMs, idle) {
  const rec = {
    at_ms: atMs, worker_id: ev.worker_id, event: ev.event, turn: ev.turn,
    bytes: Buffer.byteLength(text, 'utf8'), orchestrator_idle_at_write: idle,
    established_by: establishedBy(ev),
    exception: exceptionOf(ev), task_id: ev.task_id || null, trigger: ev.trigger || null, key: ev.key || null, // ADR 0073: E1 to E12, or null for a wake that is not an exception
  };
  if (ev.event === 'death') {
    rec.exit_code = ev.exit_code; rec.exit_signal = ev.exit_signal; rec.death_established_by = ev.death_established_by;
  }
  if (ev.event === 'paused') rec.paused_by = ev.paused_by;
  if (ev.turns_skipped) rec.turns_skipped = ev.turns_skipped;
  if (ev.event === 'policy_digest') rec.digest_n = ev.digest_n; // joins wakes[] to digests[]
  else if (ev.rider) rec.digest_n = ev.rider.n; // a digest folded into this wake joins the same way
  if (ev.event === 'stalled') rec.task_ids = ev.task_ids;
  return rec;
}

module.exports = { wakeRecord };
