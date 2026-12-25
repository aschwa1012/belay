'use strict';
// policy-merge-effect.cjs — what the merge of a policy step still open at `started` came to, for policy.list (policy-steps.cjs effectOf). A merge appends
// its row more than once: `merging` before the first branch goes in, its result at the end, and `abandoned` when a later merge finds that it
// never got there. Only the newest version of a row says how that merge stands, so no older one is read here but to find the row.

const rows = require('./rows.cjs');

const NONE = Object.freeze({ effect: null, partial: null });

// Whether the task the merge stopped on is the claim's work, or a fix made for it.
function isOf(E, taskId, workId) {
  let id = taskId;
  for (let n = 0; id && n < 100; n++) {
    if (id === workId) return true;
    const t = rows.current(E.store, 'task', id);
    id = t && t.repairs;
  }
  return false;
}

// The integration the claim's merge wrote, in its newest version, and whether the claim is the one it was made under. Works merged by one call share its row: it
// carries the trigger of the first one's claim, and the others find it by their task.
function rowOf(E, r, trig) {
  const FIRST = "SELECT i.id FROM integration i WHERE i.run_id = ? AND i.acted_by = 'policy' AND i.seq = (SELECT MIN(seq) FROM integration WHERE id = i.id)";
  const own = E.store.p(`${FIRST} AND i."trigger" = ? ORDER BY i.seq DESC LIMIT 1`).get(r.run_id, trig);
  if (own) return { row: rows.current(E.store, 'integration', own.id), own: true };
  if (r.step !== 'integrate') return null;
  for (const { id } of E.store.p(`${FIRST} AND i.written_at >= ? ORDER BY i.seq DESC`).all(r.run_id, r.at)) {
    const row = rows.current(E.store, 'integration', id);
    if (row && (row.task_ids || []).includes(r.task_id)) return { row, own: false };
  }
  return null;
}

// -> { effect, partial, in_flight?, ended? }. `effect`: the merge has a result, and the step is done. `partial`: it has none; with `in_flight` its pid is the live store
// owner's (a read takes no process snapshot, so the executor's sweep tells a reused pid by its creation time, run/policy-stale.cjs). `ended`: the merge has a result, and the step ends on it as it would have in the live run (run/policy-merge-batch.cjs): { outcome, error, row_ref? }.
function mergeEffect(E, r, trig) {
  const found = rowOf(E, r, trig);
  if (!found || !found.row) return NONE;
  const { row, own } = found, ref = `integration:${row.id}`, done = { effect: ref, partial: null };
  if (row.state === 'merging' || row.state === 'abandoned') {
    const owner = E.owner ? process.pid : (require('./lock.cjs').readOwnerLock(E.dataDir) || {}).pid;
    return { effect: null, partial: ref, ...(row.state === 'merging' && owner != null && Number(row.owner_pid) === Number(owner) ? { in_flight: true } : {}) };
  }
  if (row.state !== 'conflict' && row.state !== 'failed') return done;
  const stop = (row.conflict && row.conflict.task_id) || (row.error && row.error.task_id) || null;
  const mine = stop ? isOf(E, stop, r.task_id) : own; // a stop that names no task (the checks could not run) is every work's
  if (row.state === 'conflict' && (mine || own)) return done; // a conflict is a finished step: the plan's conflict fix or a wake takes it from the row
  if (stop && !mine && (row.merged || []).some((m) => m && m.carried_from == null && (m.task_id === r.task_id || (m.covers || []).includes(r.task_id)))) return done;
  if (stop && !mine && !own) return { ...NONE, ended: { outcome: 'skipped', error: `E_NOT_NOW: not merged: the merge stopped at a ${row.state === 'conflict' ? 'conflict' : 'failure'} on ${stop}; the claim is reopened and the step retaken` } };
  return { ...NONE, ended: { outcome: 'exception', row_ref: ref, error: `integration ${row.id} failed${row.error && row.error.message ? `: ${String(row.error.message).slice(0, 200)}` : ''}` } };
}

module.exports = { mergeEffect };
