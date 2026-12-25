'use strict';
// run-history.cjs: what an earlier life of a run left, read before the orchestrator of the present one is started (cli/run-carry-on.cjs prepare). Both
// launchers begin their wakes from it, so an old turn or an old check is not announced as if it had just happened. The new orchestrator was told in its
// prompt that the run goes on, and to read the tasks and the workers first.
//   baseline  the workers as diffWorkers (wake.cjs) had last seen them, `old_pid` naming the process of the earlier life
//   evalSeen  the map of release-eval.cjs enrichWakes: the hand-backs that were made, the checks that are over, and whether a task has a plan. The end of an old turn used to show it
//             that there is one, and with none seen a headless run's plan exceptions would not wake.
// When either read fails the history is empty: the old news is announced as before, and nothing is lost.

async function read(core, runId) {
  const baseline = {}, evalSeen = new Map();
  try {
    const PW = require('./policy-wakes.cjs');
    for (const w of (await core.worker.list({})).workers || []) if (w.run_id === runId) baseline[w.id] = { turns: w.turns || 0, state: w.state, old_pid: w.pid == null ? null : w.pid };
    const tasks = (await core.task.list({})).tasks || [], byId = new Map(tasks.map((t) => [t.id, t]));
    for (const t of tasks) {
      if (t.run_id !== runId) continue;
      require('./turn-handed.cjs').add(evalSeen, t); // its turn ended with the earlier life
      if (t.results && t.results.evaluated_at != null) evalSeen.set(t.id, t.results.evaluated_at);
      if (PW.policyOf(t, byId)) evalSeen.policyArmed = true;
      else if (PW.unplannedEscalation(t, byId) && !PW.escalationFact(t).acted) delete baseline[t.handoff.by]; // told at a turn end of its worker, and that may not have happened: the worker's old news is left to be seen. One that was sent before is claimed on disk and not sent again
    }
    return { baseline, evalSeen };
  } catch { return { baseline: {}, evalSeen: new Map() }; }
}

module.exports = { read };
