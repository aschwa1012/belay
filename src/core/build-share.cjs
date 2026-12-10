'use strict';
// build-share.cjs — tasks whose plan's build spawn carries the same `share` label use ONE plan-spawned builder (the builder's twin of review-share.cjs, whose claim reading it reuses
// with step 'build'). The builder is the worker the label's first build step spawned, read back from the claims made under the label. It is spawned once and handed each task's own
// tree, as a named builder is; each task keeps its own lease, hand-back, evaluation, review and merge, and the tasks queue behind it. A label is the orchestrator's and belongs to the
// build step: the same word on a review step is another pool, so a worker never reviews the work it built. Pure over rows, plus the store read the core's readers make. Facts only.

const RS = require('./review-share.cjs');
const { err } = require('./errors.cjs');

const parsePlan = (p) => { if (p && typeof p === 'object') return p; try { const v = typeof p === 'string' ? JSON.parse(p) : null; return v && typeof v === 'object' ? v : null; } catch { return null; } };
const spawnOf = (plan) => (plan && plan.build && typeof plan.build === 'object' && plan.build.spawn && typeof plan.build.spawn === 'object' ? plan.build.spawn : null);
const labelOf = (plan) => (spawnOf(plan) && typeof plan.build.share === 'string' ? plan.build.share : null);
// A work task's own plan: a fix, a follow-up and a review are steps of another task's plan, and never spawn this builder.
const own = (t) => !!t && !t.repairs && !t.follows_up && t.policy_made !== true && !(t.acceptance && t.acceptance.verdict === true);
const labelOfTask = (t) => (own(t) ? labelOf(parsePlan(t.policy)) : null);
const serving = (store, runId) => RS.serving(store, runId, 'build'); // label -> { worker, outcome }
const fromSteps = (steps) => RS.fromSteps(steps, 'build');
// The open tasks of the run on a label, oldest first: the tasks that hold the builder or wait behind it.
const OPEN = new Set(['open', 'assigned', 'released']);
const queueOf = (tasks, runId, label) => tasks.filter((t) => t.run_id === runId && OPEN.has(t.state) && labelOfTask(t) === label).sort((a, b) => Number(a.seq) - Number(b.seq));

// Pure: of the build candidates a pass built, one per label may spawn the label's builder, the lowest trigger seq; the others wait for it. Same rule as review's admit.
const admit = RS.admit;

// The refusals of a plan at create or amend, against the run's other tasks (`tasks`: the run's current rows; `id`: this task, whose own row is skipped). Nothing is written.
//  - a spawn id named by two tasks without one share label would be two builders that cannot both exist (an id is used once per run);
//  - one label with different spawn settings (agent_type, substrate, model, effort, or two worker_ids) is not one builder.
function refuse(tasks, id, plan) {
  const s = spawnOf(plan);
  if (!s) return;
  const label = labelOf(plan);
  for (const o of tasks) {
    if (!o || o.id === id || o.state === 'cancelled' || !own(o)) continue;
    const os = spawnOf(parsePlan(o.policy));
    if (!os) continue;
    const ol = labelOf(parsePlan(o.policy));
    if (label && ol === label) {
      const bad = ['agent_type', 'substrate', 'model', 'effort'].find((k) => (s[k] || (k === 'substrate' ? 'claude-code' : undefined)) !== (os[k] || (k === 'substrate' ? 'claude-code' : undefined)));
      if (bad) throw err('E_ARGS', `policy.build share ${label} is also on task ${o.id} with ${bad} ${os[bad] || (bad === 'substrate' ? 'claude-code' : 'the default')}, not ${s[bad] || (bad === 'substrate' ? 'claude-code' : 'the default')}: one label is one builder, so its tasks carry the same spawn settings`, { field: 'policy.build', reason: 'share_mismatch', task_id: o.id });
      if (s.worker_id && os.worker_id && s.worker_id !== os.worker_id) throw err('E_ARGS', `policy.build share ${label} is also on task ${o.id} with worker_id ${os.worker_id}, not ${s.worker_id}: one label is one builder, so give one worker_id or none`, { field: 'policy.build', reason: 'share_mismatch', task_id: o.id });
    } else if (s.worker_id && os.worker_id === s.worker_id) {
      throw err('E_ARGS', `policy.build.spawn.worker_id ${s.worker_id} is also named by task ${o.id}${ol ? ` under share ${ol}` : ''}: an id is one worker, so two tasks cannot each spawn it. To have one builder take both, give both builds the same share: <label>; otherwise name different ids or none`, { field: 'policy.build.spawn.worker_id', reason: 'repeated_spawn_id', task_id: o.id });
    }
  }
}

module.exports = { labelOf, labelOfTask, serving, fromSteps, queueOf, admit, refuse, spawnOf };
