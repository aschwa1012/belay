'use strict';
// lease-move.cjs — a task's lease moves (task_assign, worker_spawn onto a held task, task_cancel, the operator's `belay task assign`) are made one at a
// time per task, and the new holder is sent nothing on an answer that has gone stale.
//
// A move is the core's write, the old holder's stand-down (up to the notice bound and a stop) and the new holder's first message. Two moves of one task
// that overlap would each stand down the other's holder and each deliver to a holder the other has already replaced, so a move takes the task's place in
// a queue (`hold`, or `serial` around a function) and starts only after the move before it has sent its task or withheld it. A spawn keeps its place until its
// first message is written (spawn-move.cjs), because the process is launched and written to long after the assignment. The grant a move delivers is read
// again immediately before it is sent (`stillGranted`): if the lease it was granted is not the task's current, unreleased one, or the task was cancelled,
// nothing is sent. The same queue, keyed by `worker:<id>`, makes a worker's stand-downs one at a time (a worker has one interrupt in flight).
//
// A place that is never given back cannot block a task for ever: a move waits for the one before it at most WAIT_MS, then is refused E_BUSY naming it.

const { fail } = require('./errors.cjs');

const tails = new Map(); // key -> the newest entry queued on it: { done, label, since }
const WAIT_MS = 300000; // longer than a stand-down (about 25 s) or a start's startup window
const waitMs = () => {
  const n = Number(process.env.BELAY_MOVE_WAIT_MS);
  return process.env.BELAY_TEST_MODE === '1' && Number.isInteger(n) && n > 0 ? n : WAIT_MS; // the knob is test-only
};

// Takes the key's place in the queue once every earlier entry has been released; resolves { release }. `release` is idempotent. An earlier entry that is not
// released within the bound refuses this one E_BUSY (naming the entry and its age); this entry is released at once, so later ones are not held by the refusal.
async function hold(key, label = 'a lease move') {
  if (!key) return { release() {} };
  const prev = tails.get(key);
  let free; const done = new Promise((r) => { free = r; });
  const me = { done, label, since: Date.now() };
  tails.set(key, me);
  const release = () => { if (tails.get(key) === me) tails.delete(key); free(); };
  if (prev) {
    let timer;
    const ok = await Promise.race([prev.done.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), waitMs()); if (timer.unref) timer.unref(); })]);
    clearTimeout(timer);
    if (!ok) {
      release();
      fail('E_BUSY', `${label} waited ${Math.round((Date.now() - me.since) / 1000)} s for ${prev.label} on ${key}, which has not finished (started ${Math.round((Date.now() - prev.since) / 1000)} s ago); nothing was changed. Look at what ${prev.label} is waiting on (status and task_list; from the CLI, belay workers and belay tasks); once it ends, retry`, { key, waiting_for: prev.label });
    }
  }
  return { release };
}

// Runs `fn` after every earlier entry of the key has finished (its result or its failure). A failure of one does not stop the next.
async function serial(key, fn, label) {
  const h = await hold(key, label);
  try { return await fn(); } finally { h.release(); }
}

const labelOf = (l) => (l.holder_role === 'worker' ? l.holder : `${l.holder_role} ${l.holder}`);

// What is true of a task now, in words: its state and who holds it.
function where(t) {
  if (!t) return 'its state could not be read';
  if (t.state === 'cancelled') return `${t.id} is cancelled`;
  const l = t.lease;
  return l && !l.released_at ? `${t.id} is leased to ${labelOf(l)}` : `${t.id} is open, with no lease`;
}

// getTask: () => the task view (task.get). Resolves { ok: true } when `leaseId` is the task's current, unreleased lease and the task is not cancelled, else
// { ok: false, reason, now } where `now` says who holds it. A task that cannot be read is not granted.
async function stillGranted(getTask, leaseId) {
  let t;
  try { t = await getTask(); } catch (e) { return { ok: false, reason: `the task could not be read to check that the lease is still current (${(e && e.message) || e}), so nothing was sent`, now: 'its state could not be read' }; }
  if (!t) return { ok: false, reason: 'the task could not be read to check that the lease is still current, so nothing was sent', now: 'its state could not be read' };
  const now = where(t);
  if (t.state === 'cancelled') return { ok: false, reason: `the task was cancelled while the previous holder stood down (${now})`, now };
  const l = t.lease;
  if (l && !l.released_at && l.id === leaseId) return { ok: true };
  return { ok: false, reason: `the lease moved again while the previous holder stood down (${now})`, now };
}

module.exports = { hold, serial, stillGranted, where };
