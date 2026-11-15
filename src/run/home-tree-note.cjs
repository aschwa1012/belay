'use strict';
// home-tree-note.cjs — a home worker's relaunch (restart, relaunch after a death or stop, resume from a pause, adoption) starts in its home again,
// so its first text names the tree of the task it holds now, in the words of the spawn's (tree-line.cjs). Empty for a worker that is not in a
// home, one with no task, one whose relaunch reported its lease lost (the lease note stands), or a task with no tree.
const HM = require('./home.cjs');
const { treeLine } = require('./tree-line.cjs');

async function note(w, core, hold) {
  if (!HM.isHome(w) || !w.taskId || (hold && (hold.reason === 'tree_leased' || hold.reason === 'lease_lost'))) return '';
  try { return treeLine(await core.task.get({ task_id: w.taskId }), w.substrate); } catch { return ''; }
}

module.exports = { note };
