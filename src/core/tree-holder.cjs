'use strict';
// tree-holder.cjs — who is in a tree, defined once (proposed ADR 0089, pieces 2 and 4).
// A worker is IN a tree when (1) its folder is the tree or under it, or (2) it holds the tree's unreleased WORK lease.
// A work lease is a worker's lease on a task that is not a review (acceptance.verdict !== true) and whose tree, its own or
// the one it inherited with tree_of (both are the task's recorded, un-removed `worktree`), is that tree. A review lease never
// counts: a reviewer reads a tree, it does not own it. A lease that is not released counts whether or not its expiry has
// passed: the run's manager keeps a live worker's lease alive, and a worker in a long tool call is still in the tree.
// The pure functions work on task views (task.get / task.list shapes), so the run's policy code, which only has the stamped
// core view, uses the same definition as the core's own sites, which read rows.

const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const T = require('./tree-guards.cjs');
const W = () => require('./methods-worktree.cjs'); // lazy: methods-worktree requires this file back
const TERMINAL_WORKER = new Set(['stopped', 'dead', 'forgotten']);

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const treePath = (t) => (t && t.worktree && t.worktree.path && !t.worktree.removed_at ? t.worktree.path : null);

// The task's unreleased work lease on a tree at or under `dir` (or, with `around`, a tree `dir` is inside), as { task, lease }.
// `tasks`: task views, each with `lease` ({ holder, holder_role, id } or null when released or none).
function workLeases(tasks, dir, { around = false } = {}) {
  const { under } = W();
  const out = [];
  for (const t of tasks) {
    const p = treePath(t), l = t.lease;
    if (!p || isReview(t) || !l || !l.holder || l.holder_role !== 'worker' || t.state === 'done' || t.state === 'cancelled') continue;
    if (under(p, dir) || (around && under(dir, p))) out.push({ task: t, lease: l, holder: l.holder });
  }
  return out;
}

// Every task as the pure functions read it: the row, plus `lease` = its newest lease row when that is not released.
function taskViews(store) {
  const newest = new Map();
  for (const l of rows.currentAll(store, 'lease')) { const o = newest.get(l.task_id); if (!o || l.seq > o.seq) newest.set(l.task_id, l); }
  return rows.currentAll(store, 'task').map((t) => { const l = newest.get(t.id); return { ...t, lease: l && !l.released_at ? l : null }; });
}

const lenientLive = (w) => w.state === 'paused' || (w.pid == null ? (w.state === 'starting' || w.substrate === 'codex') : (pidAlive(w.pid) || (w.substrate === 'codex' && w.state === 'idle')));
// The work leases on a tree, read from the store. `exceptTask`: the task being granted (its own old lease is replaced by the grant).
// `strict`: the holder must also run or be parked, as a folder worker must (paused, or its pid alive): a holder whose process is gone with its row still
// `running` (a crashed run) is not in the tree (invariant 4). Without it a starting row with no pid yet and a Codex worker between turns count too.
function leaseHolders(E, dir, { exceptTask = null, around = false, strict = false } = {}) {
  return workLeases(taskViews(E.store), dir, { around }).filter((x) => x.task.id !== exceptTask)
    .map((x) => ({ ...x, worker: rows.current(E.store, 'worker', x.holder) }))
    .filter((x) => x.worker && !TERMINAL_WORKER.has(x.worker.state) && (!strict ? lenientLive(x.worker) : (x.worker.state === 'paused' || (x.worker.pid != null && pidAlive(x.worker.pid)))));
}

// Workers whose folder is the tree or under it and that run or can resume there (not terminal; parked, or alive by pid).
function folderWorkers(E, dir, { except = null, liveOnly = true } = {}) {
  const hits = [];
  let liveness = null;
  for (const w of rows.currentAll(E.store, 'worker')) {
    if (w.id === except || !w.worktree || TERMINAL_WORKER.has(w.state)) continue;
    if (liveOnly && !(w.state === 'paused' || (w.pid != null && pidAlive(w.pid)))) continue;
    const runLive = () => { liveness = liveness || require('./task-holds.cjs').runLiveness(E.store); return !!w.run_id && liveness(w.run_id).live; };
    const hit = T.workerInTree(w.worktree, dir, runLive);
    if (hit.match) hits.push(hit.unresolved ? { ...w, path_unresolved: true } : w);
  }
  return hits;
}

// THE definition: the first worker in `dir`, folder first, else the holder of a work lease on it; null when none. Every site that
// asks "may this tree be removed, merged under, pruned" asks this (worktree methods, sweep, merge targets).
function inTree(E, dir, opts = {}) {
  const f = folderWorkers(E, dir, { except: opts.except || null })[0];
  if (f) return f;
  const l = leaseHolders(E, dir, { exceptTask: opts.exceptTask || null, strict: true })[0];
  return l && l.worker.id !== opts.except ? { ...l.worker, via: 'lease', lease_id: l.lease.id, lease_task_id: l.task.id } : null;
}

// Is `dir` a folder inside some task's recorded tree: the worker launched there is a tree worker, not a neutral-home one.
function folderIsTree(E, dir) {
  const { under } = W();
  return rows.currentAll(E.store, 'task').map(treePath).find((p) => p && under(dir, p)) || null;
}

module.exports = { isReview, treePath, workLeases, taskViews, leaseHolders, folderWorkers, inTree, folderIsTree, TERMINAL_WORKER };
