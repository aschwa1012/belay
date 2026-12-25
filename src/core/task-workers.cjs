'use strict';
// task-workers.cjs - the workers of a task, whatever they went on to afterwards. A worker row names one task, the last it was given,
// so a worker with a next task no longer names this one: the leases (every version is kept) say who held it. A reviewer holds a lease on the review
// task, not on the work it reviews, so it is none of these. Pure over the store's rows.
//   workersOf(store, taskId)  the current worker rows, each with
//     work_tree   the tree this task's work is in: the task's own recorded tree (null once removed), else the tree the worker works in
//     head_sha    the head the row records, or null when the row's tree is now another task's
const rows = require('./rows.cjs');
const H = require('./home-folder.cjs');
const { workTreeOf } = require('./work-tree.cjs');

const norm = (p) => (p ? String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : null);

function workersOf(store, taskId) {
  const held = new Set(store.p("SELECT DISTINCT holder FROM lease WHERE task_id = ? AND holder_role = 'worker'").all(taskId).map((r) => r.holder));
  const task = rows.current(store, 'task', taskId);
  const own = task && task.worktree && task.worktree.path ? task.worktree : null;
  return rows.currentAll(store, 'worker').filter((w) => w.task_id === taskId || held.has(w.id)).map((w) => {
    const place = own ? own.path : workTreeOf(store, { ...w, task_id: taskId });
    // A worker in its home folder whose row still names this task is in this task's tree, also when that tree was removed since.
    const now = own && w.task_id === taskId && H.isHome(w.worktree, w.id) ? own.path : workTreeOf(store, w);
    return { ...w, work_tree: own && own.removed_at ? null : place, head_sha: norm(now) === norm(place) ? w.head_sha : null };
  });
}

module.exports = { workersOf };
