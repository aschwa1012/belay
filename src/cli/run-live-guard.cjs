'use strict';
// A run id whose adapter is still running is not ours to take over. The core refuses the attach too (E_RUN_LIVE); asking
// before anything is spawned or cleared keeps the live run's files and orchestrator untouched. A plain second `belay run` is
// already stopped by the owner election, so this catches an adapter left behind by a crash, and a pid that was reused (the
// recorded creation time tells those apart; see src/core/run-live.cjs).
const { adapterState, liveMessage } = require('../core/run-live.cjs');

// { row, assessment } when the run is unended, its adapter is not this process and is live or unverifiable; else null (no row,
// unreadable, a lapsed run: the attach decides).
async function liveRunRow(core, assess = adapterState) {
  try {
    const got = await core.run.get();
    const r = got && got.run;
    if (!r || r.ended_at != null || Number(r.adapter_pid) === process.pid) return null;
    const a = await assess(r);
    return a.state === 'live' ? { row: r, assessment: a } : null;
  } catch { /* no run row yet */ }
  return null;
}

function liveRunMessage(runId, hit) { return liveMessage(runId, hit.row); }

// A run id whose row has ended, or that already has tasks, is a finished or half-done run: starting under it again would
// overwrite its receipt and leave the new orchestrator unaware of what the run holds. null when the id is free to use
// (no row, or a row that never ended and holds no task), else the refusal text.
async function reusedRunMessage(core, runId) {
  let row = null;
  try { const got = await core.run.get(); row = got && got.run; } catch { /* no run row yet */ }
  if (!row) return null;
  let tasks = 0;
  try { tasks = ((await core.task.list({})).tasks || []).filter((t) => t.run_id === runId).length; } catch { /* unreadable: the ended row decides */ }
  if (row.ended_at == null && tasks === 0) return null;
  const why = row.ended_at != null ? 'has ended' : 'was started before';
  return `run ${runId} ${why}${tasks ? ` and holds ${tasks} task${tasks === 1 ? '' : 's'}` : ''}: to carry it on, start it again with --continue; otherwise use another run_id in the spec`;
}

// The refusal result of `belay run` for such a run id (the owner is shut down, nothing is written), or null to go on.
async function refuseReused({ core, runId, cont, refusal, renderText }) {
  const message = cont ? null : await reusedRunMessage(core, runId);
  return message ? refused({ core, refusal, renderText }, message, 'run.get showed an ended run or one with tasks, and --continue was not given') : null;
}

// The same for a default plan that starts a worker under an id a worker of another run has: every task that takes the plan would be refused (core/plan-worker-ids.cjs).
async function refuseUsedIds({ core, runId, plan, refusal, renderText }) {
  const ID = require('../core/plan-worker-ids.cjs');
  if (!ID.spawnIds(plan).length) return null;
  let used = [];
  try { used = ID.usedIds((await core.worker.list({ states: require('../core/schema.cjs').WORKER_STATES })).workers || [], runId, plan); } catch { /* unreadable: task.create says it */ }
  return used.length ? refused({ core, refusal, renderText }, ID.startMessage(used), 'worker.list showed workers of other runs with those ids') : null;
}

async function refused({ core, refusal, renderText }, message, establishedBy) {
  const receipt = refusal(message, process.pid, establishedBy);
  receipt.store.shutdown = await core.shutdownOwner().catch((e) => ({ error: (e && e.message) || String(e) }));
  return { code: 1, text: renderText(receipt), json: receipt };
}

module.exports = { liveRunRow, liveRunMessage, refuseReused, refuseUsedIds };
