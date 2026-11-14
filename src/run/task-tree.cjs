'use strict';
// task-tree.cjs — where a hand-back's checks run: the TASK's tree, not the folder the worker was launched in. A task's recorded worktree
// (its own, or the one it works in through tree_of, which task.create copies onto the task row) is that tree while it is not removed;
// only a task with no tree of its own falls back to the worker's folder, as before. A Claude Code worker's folder may be a neutral home.

// -> the task's live tree path, or null.
function ownTree(task) {
  const rec = task && task.worktree;
  return rec && rec.path && !rec.removed_at ? rec.path : null;
}

// -> the directory to evaluate `taskId` in: the task's tree, else `workerDir`, else null. Reads the task row (a failed read falls back).
async function treeFor(core, taskId, workerDir) {
  let task = null;
  try { task = await core.task.get({ task_id: taskId }); } catch { task = null; }
  return ownTree(task) || workerDir || null;
}

module.exports = { ownTree, treeFor };
