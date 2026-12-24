'use strict';
// views-worker.cjs — a worker's task_list. The core's rows hold every task of every run with its whole spec, check output and hand-back, and one call would
// fill much of a worker's context. A worker is shown its own run: the tasks whose lease it holds whole (`yours: true`: after a restart this may be the only
// place it finds its full spec, since the resume document is cut to 4 KB), every other task as the short row the orchestrator gets. `task_ids` gives those
// tasks whole, of any run: a fix or a review may be made in a new run for the work of one that has ended, and then names its tasks. A review handed back and not yet evaluated says so and withholds what the reviewer wrote: its verdict does not count
// yet, so nobody should act on its findings. The reviewer's own review is not withheld from it. Pure: rows in, rows out.

const V = require('./views.cjs');
const L = require('./views-lean.cjs');

const WAITING = 'handed back; belay has not evaluated this review yet, so its findings are not shown';
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const evaluated = (t) => !!t.results && Number(t.results.evaluated_at) >= Number(t.handoff.at);

function shown(t, me) {
  if (!isReview(t) || !t.handoff || t.handoff.by === me || evaluated(t)) return t;
  return { ...t, handoff: { by: t.handoff.by, at: t.handoff.at }, waiting: WAITING };
}

function whole(t) {
  const { spec_head: _h, ...row } = L.row(V.compactTask(t, { detail: true, collapse: true }));
  return { ...row, spec: t.spec, ...(t.acceptance ? { acceptance: t.acceptance } : {}) };
}

// `answer`: the core's task.list; `me`: the worker's id, `runId`: its run, both from the adapter's own arguments.
function taskList(answer, { me, runId, task_ids = null }) {
  if (!answer || !Array.isArray(answer.tasks)) return answer;
  const mine = (t) => !!t.lease && t.lease.holder_role === 'worker' && t.lease.holder === me;
  const full = (t) => (mine(t) ? { yours: true, ...whole(t) } : whole(t));
  if (Array.isArray(task_ids) && task_ids.length) {
    const missing = [...new Set(task_ids)].filter((id) => !answer.tasks.some((t) => t.id === id));
    return { tasks: answer.tasks.filter((t) => task_ids.includes(t.id)).map((t) => full(shown(t, me))), ...(missing.length ? { not_found: missing } : {}) };
  }
  const tasks = answer.tasks.filter((t) => t.run_id == null || t.run_id === runId || mine(t)).map((t) => shown(t, me));
  const others = require('./views-settled.cjs').collapse({ tasks: tasks.filter((t) => !mine(t)).map((t) => L.row(V.compactTask(t), runId)) });
  return { ...others, tasks: [...tasks.filter(mine).map(full), ...others.tasks] };
}

// The tool call: `task_ids` is the view's own argument, never the core's.
async function call(args, run, who) {
  const { task_ids, ...rest } = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (task_ids !== undefined && task_ids !== null && (!Array.isArray(task_ids) || task_ids.some((x) => typeof x !== 'string'))) throw Object.assign(new Error('task_list: task_ids must be an array of task ids'), { code: 'E_ARGS', detail: { tool: 'task_list', field: 'task_ids', expected: 'array' } });
  return taskList(await run(rest), { ...who, task_ids });
}

module.exports = { taskList, call };
