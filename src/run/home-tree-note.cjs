'use strict';
// home-tree-note.cjs — a home worker's relaunch (restart, relaunch after a death or stop, resume from a pause, adoption) starts in its home again,
// so its first text names the tree of the task it holds now, in the words of the spawn's (tree-line.cjs). Empty for a worker that is not in a
// home, one with no task, one whose relaunch reported its lease lost (the lease note stands), or a task with no tree.
const HM = require('./home.cjs');
const { treeLine, treePath } = require('./tree-line.cjs');

// A review task's tree block: the spawn's own assign answer ({ tree, trees? }) when the worker has it, else rebuilt from the trees of the tasks the review depends on (an adopted worker).
// A reviewer relaunches in its home, so it is told every launch where the work is: its folder is no tree, and a test run there would judge the wrong code.
async function reviewBlock(w, core, task) {
  if (w.review && w.review.tree) return { ...w.review, cwd: w.worktree };
  const trees = [];
  for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
    let d = null;
    try { d = await core.task.get({ task_id: id }); } catch { d = null; }
    const p = treePath(d);
    const have = p && trees.find((t) => t.tree === p);
    if (have) have.task_ids.push(id); else if (p) trees.push({ tree: p, task_id: id, task_ids: [id] });
  }
  return trees.length ? { tree: trees[0].tree, cwd: w.worktree, ...(trees.length > 1 ? { trees } : {}) } : null;
}

async function note(w, core, hold) {
  if (!HM.isHome(w) || !w.taskId || (hold && (hold.reason === 'tree_leased' || hold.reason === 'lease_lost'))) return '';
  try {
    const task = await core.task.get({ task_id: w.taskId });
    if (task && task.acceptance && task.acceptance.verdict === true) return require('./review-scratch.cjs').treeLine(await reviewBlock(w, core, task));
    return treeLine(task, w.substrate, require('./coder-tree.cjs').goesToTree(w));
  } catch { return ''; }
}

module.exports = { note };
