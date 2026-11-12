'use strict';
// queue-notice.cjs — the signal for a long queue behind one worker (ADR 0074 amendment 21). A step that names a busy worker waits with no bound, so a
// queue that has grown long must still be visible. This is a derived fact, not a wake and not an exception: it halts nothing, writes nothing, and is read
// from the wait rows the steps already carry (`skipped E_NOT_NOW: waiting for <role> <worker>, busy with task <T>, waiting since <ms>`), so it is shown once
// per queue however often it is read, and it is gone when the steps are taken (their rows end done). Pure: rows in, an answer out.

const THRESHOLD_MS = 30 * 60 * 1000; // a step queued behind the same worker longer than this is named (a constant: no run lever fits a read-only notice)

// `still(step row)`: whether the step is still due (its task not cancelled, its plan still having the step, the run live). A wait row stays `skipped` for ever once
// its step stops being due (a cancel, an amend, the run's end), so a row counts only while `still` says the step could be taken; absent, every wait row counts.
const waits = (steps, still = null) => {
  const parse = require('./policy-steps-run.cjs').parseWait;
  return (steps || []).filter((s) => s && s.outcome === 'skipped').map((s) => ({ s, w: parse(s.error) })).filter((x) => x.w && (!still || still(x.s)));
};
// The key a due candidate and a step row share (build-gate.cjs keyOf).
const stepKey = (s) => `${s.step}|${s.trigger_table}|${s.trigger_id}|${Number(s.trigger_seq) || 0}`;
// A `still` over the candidates `due()` offers.
const stillDue = (dueNow) => { const keys = new Set(dueNow.map((d) => `${d.step}|${d.trigger.table}|${d.trigger.id}|${d.trigger.seq}`)); return (s) => keys.has(stepKey(s)); };

// -> [{ worker, role, busy (the task it is busy with now), paused_by, steps: how many steps wait behind it, step_seqs, since (the oldest wait's start), waiting_ms }]
// for every worker some step has waited behind for longer than `thresholdMs`.
function queued(steps, now, thresholdMs = THRESHOLD_MS, still = null) {
  const by = new Map();
  for (const { s, w } of waits(steps, still)) {
    const g = by.get(w.worker) || { worker: w.worker, role: w.role, busy: w.busy, paused_by: w.paused_by, steps: 0, step_seqs: [], since: w.since, last: -1 };
    g.steps += 1; g.step_seqs.push(Number(s.seq));
    g.since = Math.min(g.since, w.since);
    if (Number(s.seq) > g.last) Object.assign(g, { busy: w.busy, paused_by: w.paused_by, last: Number(s.seq) }); // the newest row says what it is busy with now
    by.set(w.worker, g);
  }
  return [...by.values()].filter((g) => now - g.since > thresholdMs).map(({ last, ...g }) => ({ ...g, waiting_ms: Math.max(0, now - g.since) }));
}

// How many steps wait behind `worker` now.
const behind = (steps, worker, still = null) => waits(steps, still).filter((x) => x.w.worker === worker).length;

const text = (q) => `${q.role} ${q.worker} is ${q.paused_by ? `paused by ${q.paused_by}, holding ${q.busy === '-' ? 'no task' : `task ${q.busy}`}` : `busy with task ${q.busy}`}; ${q.steps} step${q.steps === 1 ? '' : 's'} wait${q.steps === 1 ? 's' : ''} behind it, the longest ${Math.round(q.waiting_ms / 60000)} min. Nothing is wrong: ${q.paused_by ? 'they run when it is resumed' : 'they run when it frees (stop it or give the work to another worker only if you do not want to wait)'}`;

module.exports = { THRESHOLD_MS, queued, behind, text, stillDue };
