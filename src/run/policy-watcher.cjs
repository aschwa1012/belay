'use strict';
// The policy watcher both wake paths hold, moved out of policy-wakes.cjs (which re-exports it as createPolicyWatcher). It reads the rows each poll,
// derives the exceptions and the done wake with policy-wakes.cjs, and sends each once. policy-wakes.cjs is loaded when the watcher is made, not above.

const RR = require('./read-refusal.cjs');
const RF = require('./policy-rounds.cjs');
const PW = () => require('./policy-wakes.cjs');

// The watcher both wake paths hold. `seen` is the release-eval map the caller already carries: enrichWakes sets `seen.policyTasks` (the
// task rows it read this poll) and `seen.policyArmed` once it sees a task under a plan, so a run with no plan reads nothing more.
// `enabled`: arm from the start (a run whose spec carries a plan). Reads: task.list when enrichWakes did not, then integration.list,
// policy.list and the release_failed events, only once armed. `active()` is the last derivation, for the executor's halt check.
function createPolicyWatcher({ core, runId, enabled = false, dataDir = null }) {
  const { derive, wakeOf, readRevisionsStatus, rootOf } = PW();
  const sent = new Set();
  const stepLog = core.policy && core.policy.list ? require('./step-log.cjs').createStepLog((a) => core.policy.list(a)) : null; // the whole step log, paged; only rows that can still change are read again
  let last = [];
  let lastSnap = null; // this poll's rows, for the idle close (policy-close-hold.cjs); null while the watcher is off, { failed } when the read failed
  let taskRefused = false;
  async function snapshot(seen) {
    taskRefused = false;
    let tasks = seen && seen.policyTasks; if (seen) seen.policyTasks = null;
    if (!tasks) { try { tasks = ((await core.task.list({})) || {}).tasks || []; } catch (e) { taskRefused = RR.isRefusal(e); return null; } }
    let readFailed = false, unreadable = false; // `unreadable`: a read FAILED (the store did not answer), not merely refused; `refusedOnly` on the snapshot says every rejected read was a refusal, and only the headless outage wake reads it (read-refusal.cjs). `readFailed` keeps meaning unknown facts for every rejected read.
    const bad = (e) => { readFailed = true; if (!RR.isRefusal(e)) unreadable = true; }; // a failed integration or step read is [] for the wakes, as before, and unknown facts for the idle close
    const ints = core.integration && core.integration.list ? await core.integration.list({}).then((r) => (r && r.integrations) || [], (e) => { bad(e); return []; }) : [];
    const steps = stepLog ? await stepLog.read().then((r) => r || [], (e) => { bad(e); return []; }) : [];
    const failures = await RF.readFailures(core, runId, tasks);
    let runFailed = false, life = null; // life: the present life of a run that was carried on (policy-return.cjs)
    const run = core.run && core.run.get ? await core.run.get({}).then((r) => { life = require('./policy-return.cjs').lifeOf(r); return (r && r.run) || null; }, (e) => { runFailed = true; if (!RR.isRefusal(e)) unreadable = true; return null; }) : null; // the fix caps the rounds are counted against; a failed read is unknown caps, not the default
    const { revisions, failed: revisionsFailed } = await readRevisionsStatus(core.policy, runId, tasks);
    // The executor lists a relaunch from the worker rows of a dead builder (and the kill mark of an operator's own kill); the stall predicate asks due() the
    // same question, so it needs the same rows. Read only while a task a builder may have left open exists, as the executor does.
    let workers;
    const RLN = require('./policy-relaunch.cjs'), byId = new Map(tasks.map((t) => [t.id, t]));
    if (core.worker && core.worker.list && (life || RLN.mayNeed(tasks.filter((t) => t.run_id === runId), steps, runId, (t) => rootOf(t, byId)))) workers = await core.worker.list({}).then((r) => (r && r.workers) || [], (e) => { bad(e); return undefined; });
    const KM = require('../core/kill-mark.cjs');
    return { runId, tasks, integrations: ints, steps, failures, ...(run ? { run } : {}), ...(life ? { life } : {}), rounds: { caps: runFailed ? { max: null, hard: null } : RF.capsOf(run) }, ...(workers ? { workers } : {}), ...(workers && dataDir ? { isKilled: (w) => KM.isKilled(dataDir, w.id, w.pid, w.pid_created) } : {}), ...(revisions ? { revisions } : {}), ...(revisionsFailed ? { revisionsFailed } : {}), ...(readFailed || runFailed ? { readFailed: true } : {}), ...((readFailed || runFailed) && !unreadable ? { refusedOnly: true } : {}) };
  }
  async function poll(seen) {
    if (!enabled && !(seen && seen.policyArmed)) { lastSnap = null; return []; }
    const snap = await snapshot(seen);
    lastSnap = snap || { failed: true, ...(taskRefused ? { refused: true } : {}) }; // `refused`: the task read was answered with a refusal, not a failure to read
    if (!snap) return [];
    last = derive(snap);
    const out = [];
    for (const e of last) if (!sent.has(e.uid)) { sent.add(e.uid); out.push(wakeOf(e)); }
    for (const w of require('./instruction-wake.cjs').planWakes(snap, seen && seen.ownedBy)) { const k = `${w.worker_id}:${w.key}`; if (!sent.has(k)) { sent.add(k); out.push(w); } } // work that changes files that steer an agent: told at its evaluation, halting nothing
    let done = require('./done-wake.cjs').doneOf(snap, last); // ADR 0074 amendment 4: the one routine wake, when every planned task has gone the whole way
    if (done && !sent.has(`done:${done.key}`)) {
      sent.add(`done:${done.key}`);
      const extra = await require('./done-summary.cjs').extraOf(core, runId); // the agents spawned and the cost so far, read once, when it is sent
      done = require('./done-wake.cjs').doneOf(snap, last, extra) || done;
      // The whole result stays readable after the wake is delivered: `status` returns it as last_done (done-log.cjs). One row per key: a watcher that restarted, or another process's, finds it and writes nothing.
      // When the row cannot be written the line does not point to it.
      let recorded = false;
      try {
        if (core.memory && typeof core.memory.recordEvent === 'function') {
          let have = false;
          try { have = (((await core.memory.events({ kinds: ['run_done'], run_id: runId })) || {}).events || []).some((ev) => ev.key === done.key); } catch { /* unknown: write it */ }
          if (!have) await core.memory.recordEvent({ kind: 'run_done', key: done.key, message: JSON.stringify(done.summary) });
          recorded = true;
        }
      } catch { recorded = false; }
      if (!recorded) done = require('./done-wake.cjs').doneOf(snap, last, extra, { pointer: false }) || done;
      out.push(require('./done-wake.cjs').wakeOf(runId, done));
    }
    return out;
  }
  // The done wake went and the rows still read done: the orchestrator's last word from belay is that wake, and nothing has moved since.
  const doneCurrent = () => { if (!lastSnap || lastSnap.failed) return false; const d = require('./done-wake.cjs').doneOf(lastSnap, last); return !!d && sent.has(`done:${d.key}`); };
  return { poll, active: () => last.slice(), snapshot: () => lastSnap, doneCurrent };
}

module.exports = { createPolicyWatcher };
