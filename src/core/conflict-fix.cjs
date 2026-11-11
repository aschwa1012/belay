'use strict';
// conflict-fix.cjs — a fix the plan made for an integrate conflict (the `fix_conflict` round) is not a fix round: it does not count toward max_fix_rounds or fix_hard_cap, and has its own
// bound, the run's max_conflict_rounds (default 3 per work task), so two branches cannot trade conflicts for ever. Such a fix is a task whose FIRST version a policy step wrote (a later
// version, an evaluated or leased one, carries no stamp) with the trigger { table: 'integration', id }; a fix_checks fix carries the same trigger table, so the integration's state is what
// tells them apart: a conflict. A fix the orchestrator made by hand is not stamped and counts as before. The one place the three counters (core task.create, the derived review, the
// plan's rounds, which reads the derived `conflict_fix` on the task view) agree.

const DEFAULT_MAX_CONFLICT_ROUNDS = 3;
const maxOf = (run) => (run && run.max_conflict_rounds != null ? Number(run.max_conflict_rounds) : DEFAULT_MAX_CONFLICT_ROUNDS);

// -> the Set of task ids that are conflict fixes. `stateOf(integrationId)` -> that integration row's state, or null.
function conflictIds(store, stateOf) {
  const out = new Set();
  let made;
  try { made = store.p('SELECT t.id AS id, t."trigger" AS trig FROM task t JOIN (SELECT id, MIN(seq) AS m FROM task GROUP BY id) x ON t.seq = x.m WHERE t.acted_by = \'policy\' AND t.repairs IS NOT NULL').all(); } catch { return out; }
  for (const r of made) {
    let trig = null;
    try { trig = typeof r.trig === 'string' ? JSON.parse(r.trig) : r.trig; } catch { trig = null; }
    if (trig && trig.table === 'integration' && stateOf(trig.id) === 'conflict') out.add(r.id);
  }
  return out;
}

module.exports = { DEFAULT_MAX_CONFLICT_ROUNDS, conflictIds, maxOf };
