'use strict';
// task-facts.cjs — what the orchestrator's task_list adds to its rows: `blocked_by` (the gate that holds a task that is not started or not
// merged, in words, from build-gate.cjs: the same function the plan executor takes its steps by), `evaluating` and `merging` (what runs for
// a task now and for how long), and one `belay` line naming the plan step(s) in flight or what the plan waits for. Reads only; a read that
// fails leaves the rows as they were and says so in `facts_error`, never a guess. A researcher's task also carries `files_changed`: the files that changed
// while it ran commands (a count in a listing). Under a plan, whose hand-backs wake nobody, this is where the orchestrator learns it.

async function add(answer, ctx) {
  if (!answer || !Array.isArray(answer.tasks) || !ctx || typeof ctx.call !== 'function') return answer;
  try {
    const GF = require('../run/row-facts.cjs');
    const run = ((await ctx.call('run.get', {})) || {}).run;
    if (!run) return answer;
    const f = await GF.facts({ call: ctx.call, runId: ctx.runId, run, dataDir: ctx.dataDir, runAlive: true }); // this adapter is the run's: it is alive
    if (!f) return { ...answer, facts_error: 'the task rows could not be read for blocked_by' };
    const RC = require('../core/researcher-changes.cjs'), changes = await RC.read((a) => ctx.call('memory.events', a), ctx.runId);
    const withFiles = (t) => { const c = RC.factOf(changes.filter((x) => x.tasks.includes(t.id))); return c ? { ...t, files_changed: ctx.detail ? c : c.count } : t; };
    return { ...answer, tasks: GF.annotate(answer.tasks, f.snap, f.act, f.blocked, { detail: !!ctx.detail }).map(withFiles), ...(f.belay.line ? { belay: f.belay.line } : {}) };
  } catch (e) {
    return { ...answer, facts_error: `blocked_by, evaluating and merging could not be derived: ${String((e && e.message) || e).slice(0, 120)}` };
  }
}

module.exports = { add };
