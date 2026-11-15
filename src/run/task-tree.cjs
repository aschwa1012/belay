'use strict';
// task-tree.cjs — where a hand-back's checks run: the TASK's tree, not the folder the worker was launched in. A task's recorded worktree
// (its own, or the one it works in through tree_of, which task.create copies onto the task row) is that tree while it is not removed;
// only a task with no tree of its own falls back to the worker's folder, as before. A Claude Code worker's folder may be a neutral home.

// -> the task's live tree path, or null.
function ownTree(task) {
  const rec = task && task.worktree;
  return rec && rec.path && !rec.removed_at ? rec.path : null;
}

// A review's tree is the tree it judges: the first reviewed task's (depends_on order, as core's reviewedTree takes the primary): its own live tree, else the
// non-home folder of the worker that last held it. Null when none is known. A review has no tree of its own and its hand-back is never judged in a home.
async function reviewedTree(core, task) {
  for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
    let d = null;
    try { d = await core.task.get({ task_id: id }); } catch { d = null; }
    const own = ownTree(d);
    if (own) return own;
    const holder = d && d.last_lease && d.last_lease.holder_role === 'worker' ? d.last_lease.holder : null;
    if (!holder || typeof core.worker !== 'object' || typeof core.worker.get !== 'function') continue;
    let w = null;
    try { w = await core.worker.get({ worker_id: holder }); } catch { w = null; }
    if (w && typeof w.worktree === 'string' && w.worktree && !require('./worker-dir.cjs').isHome(w)) return w.worktree;
  }
  return null;
}

// -> the directory to evaluate `taskId` in: the task's tree, else `workerDir`, else null. Reads the task row (a failed read falls back).
// `w` (optional): the worker row or object; a worker whose folder is its home folder is in no tree, so for a task with no tree of its own the answer is null
// (no folder to judge in: the caller refuses and says so; a home sits inside the project and git there would find the main checkout).
async function treeFor(core, taskId, workerDir, w = null) {
  let task = null;
  try { task = await core.task.get({ task_id: taskId }); } catch { task = null; }
  if (!ownTree(task) && w && require('./worker-dir.cjs').isHome(w)) {
    return task && task.acceptance && task.acceptance.verdict === true ? reviewedTree(core, task) : null; // a review is judged in the tree it judged, never the home
  }
  return ownTree(task) || workerDir || null;
}

module.exports = { ownTree, treeFor };
