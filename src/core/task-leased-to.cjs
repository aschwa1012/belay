'use strict';
// task-leased-to.cjs — task.list { leased_to, run_id? }: the tasks one worker has held a lease on, each with that worker's leases (api.md, "last_lease and leased_to").
// Read only. Moved out of methods-task.cjs, which is at its line budget; `view` and `forRole` are that file's own and are passed in.

const { err } = require('./errors.cjs');
const holds = require('./task-holds.cjs');
const PS = require('./policy-stamp.cjs');
const derived = require('./task-derived.cjs');

// The leases one worker has held (optionally only those of `run_id`): { id, task_id, granted_at, released_at } from each lease's newest row, oldest grant first.
function leasesOfWorker(E, workerId, runId) {
  const sql = `SELECT l.id, l.task_id, l.granted_at, l.released_at FROM lease l JOIN (SELECT id, MAX(seq) AS m FROM lease GROUP BY id) x ON l.seq = x.m
    WHERE l.holder = ? AND l.holder_role = 'worker'${runId ? ' AND l.run_id = ?' : ''} ORDER BY l.granted_at, l.seq`;
  return E.store.p(sql).all(...(runId ? [workerId, runId] : [workerId]));
}

// Refuses a malformed or a worker's call; `run_id` without `leased_to` is not looked at here (it is ignored, as it always was).
function check(caller, args) {
  if (typeof args.leased_to !== 'string' || !args.leased_to) throw err('E_ARGS', 'task.list leased_to must be a worker id');
  if (caller.role === 'worker') throw err('E_ROLE', 'task.list leased_to is the run manager\'s read of the lease history; a worker lists its tasks with task_list (no argument) and reads one with briefing (task_id)');
  if (args.run_id !== undefined && (typeof args.run_id !== 'string' || !args.run_id)) throw err('E_ARGS', 'task.list run_id must be a run id');
}

function listLeasedTo(E, caller, args, states, { view, forRole }) {
  check(caller, args);
  const mine = leasesOfWorker(E, args.leased_to, args.run_id);
  const liveness = holds.runLiveness(E.store);
  const ctx = derived.context(E);
  const by = new Map();
  for (const l of mine) { if (!by.has(l.task_id)) by.set(l.task_id, []); by.get(l.task_id).push(l); }
  const made = PS.policyMadeIds(E.store); // one pass for the list, not a read per row
  const tasks = ctx.all.filter(t => by.has(t.id) && (!states || states.has(t.state))).map(t => {
    const v = view(E, t, liveness, ctx);
    // `held`: this lease is the task's current, unreleased and unexpired lease. A lease lost to a reassign or a re-grant writes no released row, so `released_at: null` alone does not mean held.
    const leases = by.get(t.id).map(l => ({ id: l.id, granted_at: l.granted_at, released_at: l.released_at, held: !!(v.lease && v.lease.id === l.id && !v.lease.expired) }));
    return { ...forRole(caller, v), leases_of_worker: leases, policy_made: made.has(t.id) };
  });
  return { tasks };
}

module.exports = { listLeasedTo, leasesOfWorker };
