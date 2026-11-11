'use strict';
// lease-park.cjs — a paused worker is not a dead one, and its lease is not renewed while it is parked (the renewal runs in the worker's own
// process). task.ensureHold with `after_park: true` (the run manager sets it when a parked worker is resumed) gives such a worker its lease
// back when it ran out under the park: the same lease id, restated with a fresh expiry, only if it is still the task's current lease, held
// by this worker, not released, expired, and the task is still `assigned`. Anything else (the task was given to someone else, released,
// done, or the lease has not expired) is left to the ordinary rules in ensureHold, so one task's lease is never held by two live workers.

const rows = require('./rows.cjs');
const { DEFAULT_LEASE_TTL_MS } = require('./schema.cjs');

// -> the ensureHold answer fields, or null when this is not the case. `ownerOf(task)` is ensureHold's own owner check.
function regrantExpired(E, caller, task, workerId, ownerOf) {
  const cur = rows.currentLeaseForTask(E.store, task.id);
  const t = Date.now();
  if (!cur || cur.holder !== workerId || cur.holder_role !== 'worker' || cur.released_at != null || task.state !== 'assigned') return null;
  if (cur.expires_at == null || Number(cur.expires_at) >= t) return null;
  const ownerRun = ownerOf(task); const by = E.writtenBy(caller); const ttl = Number(cur.ttl_ms) > 0 ? Number(cur.ttl_ms) : DEFAULT_LEASE_TTL_MS;
  const lease = rows.append(E.store, 'lease', { ...cur, run_id: ownerRun, expires_at: t + ttl, ttl_ms: ttl }, by, t);
  const row = rows.append(E.store, 'task', { ...task, run_id: ownerRun }, by, t);
  return { run_id: ownerRun, held: true, reason: 'regranted', regranted: true, regranted_after_park: true, expired_at: Number(cur.expires_at), lease_id: lease.id, new_lease: lease, task: row };
}

module.exports = { regrantExpired };
