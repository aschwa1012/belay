'use strict';
// prune-hint.cjs -- the way out for a tree prune keeps as not merged. Prune only recognises work merged into a branch the run merged
// into; work that landed another way (a squash pull request) stays until the operator removes it. One text for every printer of a kept tree.

function keptHint(e) {
  if (!e || e.reason !== 'not_merged' || !e.task_ids || !e.task_ids.length) return '';
  return `; if this work landed another way, belay worktree remove ${e.task_ids[0]} removes it`;
}

module.exports = { keptHint };
