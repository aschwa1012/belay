'use strict';
// work-tree.cjs — the tree a worker's work is in. For a worker launched in a tree it is the worker's folder (as it always was). For a
// worker launched in its own home folder (home-folder.cjs) the folder is no tree: the tree is its task's own, recorded on the task
// (an inherited tree included), or null when the task has none or it was removed. `workerRow` is a worker row or a record with `id`,
// `worktree` and `task_id`. Pure over the store's rows.
const rows = require('./rows.cjs');
const H = require('./home-folder.cjs');

function workTreeOf(store, workerRow) {
  if (!workerRow || typeof workerRow.worktree !== 'string' || !workerRow.worktree) return null;
  if (!H.isHome(workerRow.worktree, workerRow.id)) return workerRow.worktree;
  const t = workerRow.task_id ? rows.current(store, 'task', workerRow.task_id) : null;
  const wt = t && t.worktree;
  return wt && wt.path && !wt.removed_at ? wt.path : null;
}

module.exports = { workTreeOf };
