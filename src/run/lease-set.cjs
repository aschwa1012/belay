'use strict';
// lease-set.cjs — the unreleased leases a worker holds, as the run manager keeps them: { lease_id, task_id, tree } each (tree: the task's
// live tree path, or null). Kept on the worker record (`w.leaseSet`, a Map by lease id). Added at a spawn with a task and at an assign;
// removed at a reassign and a cancel (the adapter knows those the moment it makes them); rebuilt from the store when a worker is
// adopted or relaunched, and read back from it by `held` so a release or an expiry, which only the core sees, is not kept.
const { treePath } = require('./tree-line.cjs');

const entry = (leaseId, taskId, task) => ({ lease_id: leaseId, task_id: taskId, tree: treePath(task) || null });
const setOf = (w) => (w.leaseSet instanceof Map ? w.leaseSet : (w.leaseSet = new Map()));

// A lease was granted to the worker for a task. `task` is the task row (its worktree names the tree).
function add(w, leaseId, taskId, task) {
  if (!w || !leaseId || !taskId) return false;
  const s = setOf(w);
  for (const [k, v] of s) if (v.task_id === taskId && k !== leaseId) s.delete(k); // a task has one current lease: the earlier one is superseded
  s.set(leaseId, entry(leaseId, taskId, task));
  return true;
}

// The worker no longer holds the lease (`by` a lease id) or the task (`by` a task id): a reassign, a cancel.
function drop(w, { lease_id = null, task_id = null } = {}) {
  if (!w || !(w.leaseSet instanceof Map)) return 0;
  let n = 0;
  for (const [k, v] of [...w.leaseSet]) if ((lease_id && k === lease_id) || (task_id && v.task_id === task_id)) { w.leaseSet.delete(k); n += 1; }
  return n;
}

// The store's own answer to "what does this worker hold": `task.list { leased_to }` rows whose lease of the worker's is the task's current,
// unreleased, unexpired one (`leases_of_worker[].held`, api.md). A failed read leaves the set as it was and is reported false.
async function rebuild(w, core) {
  if (!w || !core || !core.task || typeof core.task.list !== 'function') return false;
  let rows;
  try { rows = ((await core.task.list({ leased_to: w.id })) || {}).tasks; } catch { return false; }
  if (!Array.isArray(rows)) return false;
  const next = new Map();
  for (const t of rows) {
    const mine = Array.isArray(t.leases_of_worker) ? t.leases_of_worker.filter((l) => l && l.held === true) : [];
    for (const l of mine) next.set(l.id, entry(l.id, t.id, t));
  }
  w.leaseSet = next;
  return true;
}

// The accessor: the worker's unreleased leases now, [{ lease_id, task_id, tree }], read from the store when it answers.
async function held(w, core) {
  if (!w) return [];
  await rebuild(w, core);
  return [...setOf(w).values()].map((e) => ({ ...e }));
}

module.exports = { add, drop, rebuild, held };
