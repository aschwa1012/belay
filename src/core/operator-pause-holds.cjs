'use strict';
// operator-pause-holds.cjs — a task whose worker the OPERATOR paused (`belay pause <worker>`) stays with that worker: the orchestrator may not
// give it to another worker (task.assign, a spawn onto the task, a plan step that would replace the holder). Only the operator's own
// pause counts. A worker the orchestrator paused is unaffected, and so is a worker a run pause parked (a budget or embedder cause is
// recorded as `operator:<pid> [cause]`; the operator's own run pause already stops every assign through the paused-run gate, which
// lifts with the run). The orchestrator's cancel of such a task is refused too (cancel and re-create would move the work). The operator's
// calls are never refused here.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');

// A pause recorded by the operator's command: `operator:<pid>` and nothing after it (a run pause's cause adds ` [..]`).
const byOperatorCommand = (by) => typeof by === 'string' && /^operator:\d+$/.test(by);

function refuseIfOperatorPaused(E, caller, task, old, workerId, doing = 'give it to another worker') {
  if (!caller || caller.role !== 'orchestrator' || !old || old.released_at || old.holder_role !== 'worker' || old.holder === workerId) return;
  const w = rows.current(E.store, 'worker', old.holder);
  if (!w || w.state !== 'paused' || !byOperatorCommand(w.paused_by)) return;
  throw err('E_OPERATOR_HOLDS', `the operator paused worker ${old.holder} (${w.paused_by}), so task ${task.id} stays with it: the orchestrator cannot ${doing}. The operator lifts the pause with: belay resume ${old.holder}`,
    { task_id: task.id, holder: old.holder, paused_by: w.paused_by, resumable_by: 'operator', lease_id: old.id });
}

module.exports = { refuseIfOperatorPaused, byOperatorCommand };
