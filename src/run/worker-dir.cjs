'use strict';
// worker-dir.cjs — what "the worker's folder" means to a plan step (proposed ADR 0089 piece 1). A worker row's `worktree` is the folder the worker
// starts in: its tree for a worker launched in one, its own home folder (<data>/workers/<id>/home) for a Claude Code worker that goes to its work.
// A step that asks where a restarted builder would work asks the TASK: the tree the task is worked in. A step that asks the core whether a task may
// go to the worker (`check_only`) says the worker's substrate when its folder is a home, so the core applies the tree's lease and not the folder rule.
const H = require('../core/home-folder.cjs');

const isHome = (w) => !!w && H.isHome(w.worktree, w.id);

// The tree `w` works `taskId` in: the task's own live tree for a home-folder worker (null if it has none), else the worker's folder.
async function treeFor(core, w, taskId) {
  if (!w || typeof w.worktree !== 'string' || !w.worktree) return null;
  if (!isHome(w)) return w.worktree;
  let t = null;
  try { t = taskId ? await core.task.get({ task_id: taskId }) : null; } catch { return null; }
  const wt = t && t.worktree;
  return wt && wt.path && !wt.removed_at ? wt.path : null;
}

// The `task.assign { check_only }` arguments that ask about worker `w`: its folder, and for a home-folder worker its substrate.
const checkArgs = (w) => (w && typeof w.worktree === 'string' && w.worktree ? { worktree: w.worktree, ...(isHome(w) ? { substrate: w.substrate } : {}) } : {});

module.exports = { isHome, treeFor, checkArgs };
