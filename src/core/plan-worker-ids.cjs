'use strict';
// plan-worker-ids.cjs — a worker id a plan asks belay to spawn, held against the store when the plan is written, and at the start of a run for its default plan.
// An id stays taken for every other run (its row and its directory: run/spawn-args.cjs checkIdFree), so an id a worker of ANOTHER run has can never be spawned: the step
// would fail when it comes due and halt the task then. The run's own workers are never refused here: a plan may be written again after its worker was spawned.

const { err } = require('./errors.cjs');

// The ids a plan spawns by name: [{ step, field, id }].
function spawnIds(plan) {
  const out = [];
  const add = (step, field, s) => { if (s && s.spawn && s.spawn.worker_id) out.push({ step, field: `${field}.spawn.worker_id`, id: s.spawn.worker_id }); };
  add('build', 'policy.build', plan && plan.build);
  const review = plan && plan.review;
  require('./review-entries.cjs').entries(review).forEach((e, i) => add('review', Array.isArray(review) ? `policy.review[${i}]` : 'policy.review', e));
  return out;
}

// Pure: the named ids that workers of other runs have, each with that run: [{ step, field, id, run_id, state }]. Ids compare without case, as a directory name does on Windows.
function usedIds(workers, runId, plan) {
  const others = new Map(workers.filter((w) => w.run_id !== runId).map((w) => [String(w.id).toLowerCase(), w]));
  return spawnIds(plan).filter((x) => others.has(x.id.toLowerCase())).map((x) => { const w = others.get(x.id.toLowerCase()); return { ...x, run_id: w.run_id, state: w.state }; });
}

const listed = (used) => used.map((u) => `${u.field} ${u.id} (a worker of run ${u.run_id}, ${u.state})`).join('; ');
const WHY = 'a worker id that another run of the project used stays taken, so belay could never start a worker under it';
const WHERE = 'policy in the run spec, or run.policy in belay.config.json';

// `stated`: the plan the caller wrote; a step it does not state came from the run's default plan, which is the user's to change.
function message(used, stated) {
  const dflt = [...new Set(used.filter((u) => !(stated && stated[u.step] !== undefined)).map((u) => u.step))];
  return `${WHY}: ${listed(used)}. Name another id, or leave worker_id out and belay picks a free one${dflt.length ? `. ${dflt.map((s) => `policy.${s}`).join(' and ')} came from the run's default plan: state ${dflt.length === 1 ? 'that step' : 'those steps'} in the task's own policy, and tell the user to change the id there (${WHERE})` : ''}`;
}
const startMessage = (used) => `the run's default plan cannot be carried out: ${WHY}: ${listed(used)}. Change the id, or leave worker_id out and belay picks a free one (${WHERE})`;

// Refuses a plan that names such ids, all of them at once; throws E_ARGS, nothing written. `before`: the plan an amend replaces, whose own ids are not judged again.
function refuse(store, runId, plan, stated, before = null) {
  if (!spawnIds(plan).length) return;
  const had = new Set(spawnIds(before).map((x) => x.id));
  const used = usedIds(require('./rows.cjs').currentAll(store, 'worker'), runId, plan).filter((u) => !had.has(u.id));
  if (used.length) throw err('E_ARGS', message(used, stated), { field: used[0].field, reason: 'used_worker_id', used: used.map((u) => ({ field: u.field, worker_id: u.id, run_id: u.run_id })) });
}

module.exports = { refuse, usedIds, message, startMessage, spawnIds };
