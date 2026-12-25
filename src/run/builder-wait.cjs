'use strict';
// builder-wait.cjs — a build task queued behind a builder that already holds another task (a build `share` label's builder, or `build: { worker }` naming a busy
// worker) is a wait on that builder: due() still lists it (`waits`), it is never `capped` and spends no build slot, since the builder's own task already holds one
// (policy-exec.cjs due, buildsInFlight). One share label with N queued tasks uses one slot. Readers (gate-facts.cjs) word the wait from the same `waits`.
//   waits: { worker, task }            a named or label builder, busy with `task` (leased to it, or being handed it)
//   waits: { spawn: true, share, task } a share label whose builder is not spawned yet: `task` is the task that spawns it
// Pure over rows.

const { holdsLease } = require('./lease-reads.cjs');
const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);

// worker id -> the task it holds: an unexpired lease whose holder is alive (a dead holder's task is not a busy builder: the step brings the worker back).
function busyMap(tasks) {
  const out = new Map();
  for (const t of tasks || []) {
    const l = t.lease;
    if (!holdsLease(t) || l.released_at || !l.holder || t.state === 'done' || t.state === 'cancelled' || t.holder_pid_alive === false) continue;
    if (!out.has(l.holder)) out.set(l.holder, t.id);
  }
  return out;
}
// The same, plus a build or relaunch claim a pass has `started` for a worker (the task is being handed to it: no lease yet).
function busyNow(tasks, steps, runId) {
  const out = busyMap(tasks);
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  for (const s of steps || []) {
    if (s.run_id !== runId || !['build', 'relaunch', 'return'].includes(s.step) || s.outcome !== 'started' || !s.worker_id || out.has(s.worker_id)) continue;
    const t = byId.get(s.task_id);
    if (t && !isReview(t) && t.state !== 'done' && t.state !== 'cancelled' && !holdsLease(t)) out.set(s.worker_id, t.id);
  }
  return out;
}
// The task whose build claim spawns the label's builder (the lowest-seq claim under the label that names a worker and is started or done).
function spawnerOf(steps, label) {
  const l = (steps || []).filter((s) => s && s.step === 'build' && s.share === label && s.worker_id && (s.outcome === 'done' || s.outcome === 'started')).sort((a, b) => Number(a.seq) - Number(b.seq))[0];
  return l ? l.task_id : null;
}
const spawnWait = (cand, share, task) => { const { capped, ...rest } = cand; return { ...rest, worker: null, waits: { spawn: true, share, task: task || null } }; };
// The words of a wait, for the readers.
function words(w) {
  if (!w) return null;
  if (w.spawn) return `waiting for the builder of share ${w.share}, which ${w.task ? `task ${w.task} spawns` : 'another task spawns'} and is not up yet; no build slot is spent while it waits`;
  return `waiting for builder ${w.worker}, busy with task ${w.task}; it is handed this task once it is free, and no build slot is spent while it waits`;
}

module.exports = { busyMap, busyNow, spawnerOf, spawnWait, words };
