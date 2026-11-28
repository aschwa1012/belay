'use strict';
// review-wait.cjs — a review (or re-review) step whose named or shared reviewer holds another task is a wait on that reviewer, as a build queued behind a busy
// builder is (builder-wait.cjs). due() still lists the step, marked `waits: { role: 'reviewer', worker, task }`: the step goes on running (it writes its E_NOT_NOW
// wait row and is retaken once the reviewer is free), but it is not a step due and untaken, and a review task queued for that reviewer is not "nobody assigned".
// Readers: gate-facts.cjs (task_list's blocked_by), stall-quiet.cjs (the due filter), stall-wake.cjs (the open tasks a wake names). Pure over rows.

const WAITING = new Set(['review', 're_review']);
const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);

// Marks the review steps of `out` (due()'s candidates) whose worker is busy with another task. `busyW`: worker id -> the task it holds (builder-wait.cjs busyNow).
// A task the worker holds that is itself a review of this candidate's work is not another task.
function mark(out, busyW, byId) {
  return out.map((c) => {
    if (!WAITING.has(c.step) || !c.worker || c.waits) return c;
    const task = busyW.get(c.worker);
    if (!task || task === c.task_id) return c;
    const t = byId.get(task);
    if (t && isReview(t) && (Array.isArray(t.depends_on) ? t.depends_on : []).includes(c.task_id)) return c;
    return { ...c, waits: { role: 'reviewer', worker: c.worker, task } };
  });
}
const is = (c) => !!(c && c.waits && c.waits.role === 'reviewer');

// The words of the wait, for the readers.
const words = (w) => `waiting for reviewer ${w.worker}, busy with task ${w.task}; it is handed this review once it is free`;

// The task ids that are queued behind a busy reviewer: the step's work task, and every open review of that work nobody holds yet. `due`: carriage firstDue.
// `workers` (worker rows, optional): a reviewer whose row is present and dead is not busy, its task is the orchestrator's.
// `steps` (the run's step rows): the wait counts only once the step's latest row is its E_NOT_NOW skip; a step due with no such row has not been taken, which is
// belay's to do, so it stays "due, not taken" and its review stays named.
const latest = (steps, c) => (steps || []).filter((s) => s.step === c.step && s.task_id === c.task_id).sort((a, b) => Number(b.seq) - Number(a.seq))[0];
const rowed = (steps, c) => { const s = latest(steps, c); return !!s && s.outcome === 'skipped' && /^E_NOT_NOW/.test(String(s.error || '')); };
function queuedIds(due, tasks, workers = null, steps = []) {
  const out = new Set();
  for (const c of due || []) {
    if (!is(c) || !rowed(steps, c)) continue;
    if (Array.isArray(workers)) { const w = workers.find((x) => x.id === c.waits.worker); if (w && (w.pid_alive === false || (w.state !== 'running' && w.state !== 'starting'))) continue; }
    out.add(c.task_id);
    for (const t of tasks) if (isReview(t) && t.state === 'open' && !t.lease && (Array.isArray(t.depends_on) ? t.depends_on : []).includes(c.task_id)) out.add(t.id);
  }
  return out;
}

module.exports = { mark, is, words, queuedIds };
