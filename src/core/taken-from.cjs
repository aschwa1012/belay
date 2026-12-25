'use strict';
// taken-from.cjs — the worker the operator took a task from (lease.takeControl), for the operator's assign that gives the task to somebody. take-control pauses that
// worker, but a pause can fail and a Codex worker is never paused, so it may still be writing: `belay task assign` stands it down before the new holder is sent the
// task. The operator's lease alone does not name it: it is the holder of the lease that one superseded, unreleased until then.

const rows = require('./rows.cjs');

const ENDED = new Set(['paused', 'stopped', 'dead', 'forgotten']);

// `old`: the lease an assign replaced. -> { taken_from: { worker_id, ended_since } }, or {} when it is not the operator's or no worker held the task when they took it.
// `ended_since`: the worker's process ended after the take and it runs again, so its launch text has named the task as no longer its own and nothing needs to be cut.
function of(store, old) {
  let op = old;
  if (!op || op.holder_role !== 'operator' || op.released_at != null) return {};
  let l = op.supersedes ? rows.current(store, 'lease', op.supersedes) : null;
  for (let n = 0; l && l.holder_role === 'operator' && l.supersedes && n < 1000; n++) { op = l; l = rows.current(store, 'lease', l.supersedes); } // taken twice
  if (!l || l.holder_role !== 'worker' || Number(l.released_at) !== Number(op.granted_at)) return {}; // takeControl releases the lease it takes at the moment it grants its own; an earlier release was a hand-back
  const w = rows.current(store, 'worker', l.holder);
  const ended_since = !!w && !ENDED.has(w.state) && rows.history(store, 'worker', l.holder).some((r) => ENDED.has(r.state) && Number(r.written_at) >= Number(op.granted_at));
  return { taken_from: { worker_id: l.holder, ended_since } };
}

module.exports = { of };
