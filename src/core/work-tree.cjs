'use strict';
// work-tree.cjs — the tree a worker's work is in. For a worker launched in a tree it is the worker's folder (as it always was). For a
// worker launched in its own home folder (home-folder.cjs) the folder is no tree: the tree is its task's own, recorded on the task
// (an inherited tree included), else the one live tree its dependencies name (a review's reviewed work), or null. `workerRow` is a worker row or a record with `id`,
// `worktree` and `task_id`. Pure over the store's rows.
const rows = require('./rows.cjs');
const H = require('./home-folder.cjs');

function workTreeOf(store, workerRow) {
  if (!workerRow || typeof workerRow.worktree !== 'string' || !workerRow.worktree) return null;
  if (!H.isHome(workerRow.worktree, workerRow.id)) return workerRow.worktree;
  const t = workerRow.task_id ? rows.current(store, 'task', workerRow.task_id) : null;
  const live = (x) => (x && x.worktree && x.worktree.path && !x.worktree.removed_at ? x.worktree.path : null);
  if (live(t)) return live(t);
  // A review task has no tree of its own: the tree is the reviewed work's, when its dependencies name exactly one.
  const deps = new Set(((t && t.depends_on) || []).map((id) => live(rows.current(store, 'task', id))).filter(Boolean));
  return deps.size === 1 ? [...deps][0] : null;
}

module.exports = { workTreeOf };
