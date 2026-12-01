'use strict';
// status-facts.cjs: adds, to the orchestrator's `status` answer, the per-worker facts worker_wait's answer also carries
// (run/wait-facts.cjs: idle_without_task, queued_dropped, previous_row_dropped). It reads only a run manager that is already open (a
// status call never opens one) and adds a field only where there is something to say, so an answer with nothing to report is unchanged.

// `runId` is this adapter's run: worker ids are unique per run only, and `status` lists the current row of every id of every run, so a
// fact goes only onto an entry of this run (status-context.cjs guards the same case).
async function add(answer, manager, runId = null) {
  if (!manager || typeof manager.waitFacts !== 'function' || !answer || !Array.isArray(answer.workers)) return answer;
  let facts;
  try { facts = await manager.waitFacts(); } catch { return answer; } // the facts are extra: a failed derivation leaves the ladder as it was
  if (!facts || !Object.keys(facts).length) return answer;
  return { ...answer, workers: answer.workers.map((w) => (w && facts[w.id] && (runId == null || w.run_id === runId) ?{ ...w, ...facts[w.id] } : w)) };
}

module.exports = { add };
