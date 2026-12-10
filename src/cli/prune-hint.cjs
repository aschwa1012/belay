'use strict';
// prune-hint.cjs -- the way out for a tree prune keeps as not merged. Prune recognises work merged into a branch the run merged into,
// and, when a ref is named (landed_on), work that landed on that ref (a squash pull request). Work that landed another way stays until
// the operator removes it. One text for every printer of a kept tree.

function keptHint(e) {
  if (!e || e.reason !== 'not_merged' || !e.task_ids || !e.task_ids.length) return '';
  const checked = /not landed on /.test(String(e.detail || '')); // a ref was named and the work is not on it
  return `; if this work landed ${checked ? 'another way' : 'on a ref you keep current, name it (landed_on, or --landed-on with prune); if it landed another way'}, belay worktree remove ${e.task_ids[0]} removes it`;
}

module.exports = { keptHint };
