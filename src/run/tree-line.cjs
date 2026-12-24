'use strict';
// tree-line.cjs — the sentence that names the tree a task is worked in. A Claude Code worker may start in a folder that is not the
// task's tree, so a task that has a tree (its own, or another task's through tree_of; not removed) says which one, gives its
// absolute path, and says to work there by absolute path. A task with no tree, and a Codex worker (which starts in the tree), read nothing new.
const fwd = (p) => String(p).replace(/\\/g, '/');

// The task's tree path, or '' when it has none (no record, no path, or removed).
function treePath(task) {
  const wt = task && task.worktree;
  return wt && typeof wt.path === 'string' && wt.path && !wt.removed_at ? fwd(wt.path) : '';
}

// '' or "\n\nThis task is worked in ...". `substrate` is the worker's ('codex' reads today's text); null (unknown) is told as Claude Code.
// `ownFiles`: the worker was started in a task's tree (coder-tree.cjs), this one or an earlier one: the words hold for both.
function treeLine(task, substrate, ownFiles = false) {
  const p = treePath(task);
  if (!p || substrate === 'codex' || (task.acceptance && task.acceptance.verdict === true)) return ''; // a reviewer reads the reviewed tree from its own line (review-scratch.cjs)
  if (ownFiles) return `\n\nThis task is worked in its tree at ${p} (absolute path). Read, edit, run commands and commit there and nowhere else. If that is not your current folder, use absolute paths (for example \`git -C ${p} status\`).`;
  return `\n\nThis task is worked in its tree at ${p} (absolute path). Read, edit, run commands and commit there by absolute path (for example \`git -C ${p} status\`), not in your current folder.`;
}

module.exports = { treeLine, treePath };
