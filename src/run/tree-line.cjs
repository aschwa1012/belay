'use strict';
// tree-line.cjs — the sentence that names the tree a task is worked in. A Claude Code worker may start in a folder that is not the
// task's tree, so a task that has a tree (its own, or another task's through tree_of; not removed) says which one, gives its
// absolute path, and says to work there by absolute path. A Codex worker starts in the tree, so it is not told where to work. Both are
// told when the tree's node_modules is a link to the user's own (tree-modules.cjs makes one when it cannot copy the folder). A task with no tree reads nothing new.
const fs = require('node:fs');
const path = require('node:path');
const fwd = (p) => String(p).replace(/\\/g, '/');

// The task's tree path, or '' when it has none (no record, no path, or removed).
function treePath(task) {
  const wt = task && task.worktree;
  return wt && typeof wt.path === 'string' && wt.path && !wt.removed_at ? fwd(wt.path) : '';
}

// '' unless the tree's node_modules is a link now. `npm ci` through it empties the user's own folder. `npm install` leaves that folder
// alone: it removes the link, then fetches, then makes a real folder, so one that fails leaves the tree with no packages (measured on npm 11).
function sharedModulesLine(p) {
  try { if (!fs.lstatSync(path.join(p, 'node_modules')).isSymbolicLink()) return ''; } catch { return ''; }
  return '\n\n`node_modules` in this task\'s tree is a link to the user\'s own copy, which other workers use too: never run `npm ci` there and never delete anything inside it. If a package is missing and you have network access, use `npm install` there: it replaces the link with the tree\'s own folder, but if it fails the tree has no packages until one succeeds. Without network access, or in a project that does not use npm, install nothing and name the missing package in your hand-back.';
}

// "\n\nThis task is worked in ...". `ownFiles`: the worker was started in a task's tree (coder-tree.cjs), this one or an earlier one: the words hold for both.
function whereLine(p, ownFiles) {
  if (ownFiles) return `\n\nThis task is worked in its tree at ${p} (absolute path). Read, edit, run commands and commit there and nowhere else. If that is not your current folder, use absolute paths (for example \`git -C ${p} status\`).`;
  return `\n\nThis task is worked in its tree at ${p} (absolute path). Read, edit, run commands and commit there by absolute path (for example \`git -C ${p} status\`), not in your current folder.`;
}

// '' or where the task is worked, then the shared node_modules line and the packages to build first. `substrate` is the worker's ('codex' reads only the latter two); null (unknown) is told as Claude Code.
function treeLine(task, substrate, ownFiles = false) {
  const p = treePath(task);
  if (!p || (task.acceptance && task.acceptance.verdict === true)) return ''; // a reviewer reads the reviewed tree from its own line (review-scratch.cjs)
  return (substrate === 'codex' ? '' : whereLine(p, ownFiles)) + sharedModulesLine(p) + require('../core/unbuilt-packages.cjs').workerLine(task.worktree);
}

module.exports = { treeLine, treePath };
