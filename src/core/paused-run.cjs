'use strict';
// paused-run.cjs — a paused run starts no new work (a proposed amendment to the run pause). While the run's row says paused, the
// orchestrator's task.assign (a worker_spawn with a task assigns too) is refused E_PAUSED, whatever the pause's reason; the operator's
// calls are not. A read of the run row only when the caller is the orchestrator, so no other path pays for it.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');

function pausedMessage(run, { restart = false } = {}) {
  return `run ${run.id} is paused (${run.paused_by || 'paused'}), and a paused run ${restart ? 'restarts no worker' : 'starts no new work'}: wait for the operator's resume`;
}

function refuseIfPaused(E, caller, { restart = false } = {}) {
  if (!caller || caller.role !== 'orchestrator' || !caller.run_id) return;
  // an interactive run: the orchestrator is the user's own session, so a spawn is not gated; a restart's relaunch is, in any run
  if (!restart && E.owner && E.owner.opts && E.owner.opts.gateOnPause === false) return;
  const run = rows.current(E.store, 'run', caller.run_id);
  if (run && run.paused_at != null && run.ended_at == null) throw err('E_PAUSED', pausedMessage(run, { restart }), { run_id: run.id, paused_by: run.paused_by, paused_at: run.paused_at });
}

// Wraps a method (E, caller, args): an assign that only checks (`check_only`) writes nothing, so it is allowed.
const gate = (fn) => (E, caller, args) => {
  if (!(args && args.check_only)) refuseIfPaused(E, caller);
  return fn(E, caller, args);
};

// run.assertNotPaused: the run manager's check before it spawns or restarts a worker. A write-kind call so it always reaches the owner,
// which holds the one fact (gateOnPause) that says whether this run's orchestrator is gated. Writes nothing.
// `restart: true` (a restart's relaunch) is refused in a paused run whether or not the run is gated.
async function assertNotPaused(E, caller, args) { refuseIfPaused(E, caller, { restart: !!(args && args.restart === true) }); return { paused: false }; }

// The orchestrator is told of a run pause by the answers it plans on: a task made, assigned or fixed (and a spawn on a task, which assigns), and
// `status`. An interactive orchestrator is not interrupted by the pause, and otherwise hears of it only at the resume. The line says what is
// true in every run: an interactive one still lets the orchestrator start work itself. null when the run is not paused.
const TELLS = new Set(['task.create', 'task.assign', 'task.fixFromReview']);
const pausedLine = (run) => (run && run.paused_at != null && run.ended_at == null
  ? `run ${run.id} is paused by ${run.paused_by || 'an unknown caller'}: belay takes no step of a plan, parked workers stay parked and no wake reaches you until the operator resumes it (belay resume ${run.id}${/\[budget [(]/.test(run.paused_by || '') ? ' with a higher limit or --over-budget: while the limit is reached, the bare command is refused and names the options' : ''})` : null);
// `run`: the row dispatch has already read for this call.
const told = (method, run, out) => {
  const line = TELLS.has(method) && out && typeof out === 'object' && !Array.isArray(out) ? pausedLine(run) : null;
  return line ? { ...out, run_paused: line } : out;
};

module.exports = { pausedLine, told, refuseIfPaused, gate, pausedMessage, assertNotPaused };
