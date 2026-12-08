'use strict';
// run-end-lapsed.cjs — run.endLapsed: at the start of `belay run`, record the end of earlier runs whose processes are proven gone (a
// restart or a kill left them unended). The proof is the one the dead-tree cleanup trusts (run-lapsed.cjs: the run process and every
// other process its present life recorded, by pid and creation time against one snapshot); a run that cannot be proven gone is left alone.
// The end is written the way run.end writes it (its workers' rows are closed the same way) at the time it is recorded, with an exit_reason
// that says it was recorded later by another run: it does not claim when the run died.

const rows = require('./rows.cjs');
const L = require('./run-lapsed.cjs');

// -> { ended: [{ run_id, workers_marked_dead }], left: [{ run_id, reason }] }
async function endLapsed(E, caller) {
  const ids = rows.currentAll(E.store, 'run').filter((r) => r.ended_at == null && r.id !== caller.run_id).map((r) => r.id);
  const out = { ended: [], left: [] };
  if (!ids.length) return out;
  const judged = await L.lapsedRuns(E, ids);
  const end = require('./methods-run-life.cjs').end;
  for (const id of ids) {
    const j = judged.get(id);
    const cur = rows.current(E.store, 'run', id);
    if (!j.lapsed || !cur || cur.ended_at != null || cur.seq !== j.seq) { out.left.push({ run_id: id, reason: j.lapsed ? 'run_changed' : j.reason }); continue; }
    const r = await end(E, { ...caller, run_id: id }, { exit_reason: `process gone; end recorded at ${new Date().toISOString()} by the start of run ${caller.run_id}` });
    out.ended.push({ run_id: id, workers_marked_dead: r.workers_marked_dead.map((m) => m.worker_id) });
  }
  return out;
}

module.exports = { endLapsed };
