'use strict';
// review-merge-wait.cjs — a review over several tasks that could never start. A review is assigned only once every task it covers is done. Under a plan, a task whose
// build step is the plan's is built only after each task it depends on is done and, when that task's plan merges it (`integrate`), merged (run/build-gate.cjs depBlock).
// A work merges only after its review holds. So a review over A and B, where B is built by the plan after A is merged, waits for B to be done, B waits for A to merge,
// and A waits for the review: nothing moves, and no row says why. This reads that from the rows and refuses the review at creation, naming the pair and the ways out.
// It reads state too: a dependent already done or a predecessor already merged with its checks passing is no deadlock (a dependent only handed out is not: its holder can die and it goes back to open). A later amend of a covered
// task's plan can make the same deadlock, so the amend asks as well (checkAmend).
// The gate is the plan's build step alone: a dependent the orchestrator builds itself (no `build` in its plan, assigned with task_assign) needs the predecessor `done` and
// nothing more (methods-task.cjs dependency gate), so a review over such a pair can start.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');

const planOf = (t) => (t && t.policy && typeof t.policy === 'object' ? t.policy : null); // the task's own stored plan: the build gate reads no inherited one for a work

// -> true when task `b` is built by the plan only after the merge of task `a` (through any chain of open dependents), else false. `get(id)` -> the task row;
// `merged(id)` -> whether that task is merged with its checks passing.
function waitsForMerge(get, b, a, merged = () => false, seen = new Set()) {
  const t = get(b);
  const p = planOf(t);
  if (!t || t.state === 'done' || t.repairs || !p || !p.build || seen.has(b)) return false;
  seen.add(b);
  const mergesA = !!(planOf(get(a)) || {}).integrate && !merged(a);
  // A dependency on a review waits for the works it judged (review-deps.cjs).
  return require('./review-deps.cjs').worksBehind(t.depends_on, get).some((d) => (d === a && mergesA) || waitsForMerge(get, d, a, merged, seen));
}

// -> { waiting, merge_of } for the first pair of `deps` in that state, else null. `override`: { id, policy }, a plan about to replace a task's own.
function find(E, deps, override = null) {
  const get = (id) => { const t = rows.current(E.store, 'task', id); return override && t && id === override.id ? { ...t, policy: override.policy } : t; };
  let ctx = null;
  const merged = (id) => { // read only once the plans name a pair
    const D = require('./task-derived.cjs');
    ctx = ctx || D.context(E);
    const i = D.of(rows.current(E.store, 'task', id), ctx).integration;
    return !!(i && i.state === 'merged' && i.passed !== false && i.checks_passed !== false && !(i.checks_unfinished && i.checks_unfinished.length));
  };
  for (const a of deps) for (const b of deps) if (a !== b && waitsForMerge(get, b, a, merged)) return { waiting: b, merge_of: a };
  return null;
}

const refusal = (r, tail) => err('E_ARGS', `a review over ${r.merge_of} and ${r.waiting} could never start: it is assigned only once both are done, ${r.waiting} is built by its plan only after ${r.merge_of} is merged (its plan merges on a hold), and ${r.merge_of} merges only after a review of it holds. Make one review of each (the same worker can take both, review: { worker }), or review ${r.merge_of} first and ${r.waiting} after it merges, or build ${r.waiting} yourself with task_assign (it needs ${r.merge_of} done, not merged). ${tail}`, { field: 'depends_on', reason: 'review_waits_for_merge', waiting: r.waiting, merge_of: r.merge_of });

// Throws E_ARGS when two of the tasks a new review covers are in that state. `deps`: the review's depends_on.
function check(E, deps) {
  const r = find(E, deps);
  if (r) throw refusal(r, 'Nothing was written');
}

// A policy amend of `task` to `policy`: every open review over several tasks whose covered tasks reach `task` through depends_on (it names it, or a chain through
// uncovered tasks leads to it) is asked again with the new plan. Throws E_ARGS, nothing written. Reads: nothing unless the amend adds a build or integrate step the old plan
// lacked (only those can make a wait); then the run's task rows once, and the dependency rows of each candidate review's tasks. A wait that stood before the amend is not this amend's.
function checkAmend(E, task, policy) {
  const was = planOf(task) || {}, now = policy || {};
  if (!((now.build && !was.build) || (now.integrate && !was.integrate))) return;
  const all = rows.currentAll(E.store, 'task').filter((t) => t.run_id === task.run_id);
  const byId = new Map(all.map((t) => [t.id, t]));
  const reaches = (id, seen = new Set()) => id === task.id || (!seen.has(id) && seen.add(id) && ((byId.get(id) || {}).depends_on || []).some((d) => reaches(d, seen)));
  for (const t of all) {
    if (t.state !== 'open' || !t.acceptance || t.acceptance.verdict !== true || !Array.isArray(t.depends_on) || t.depends_on.length < 2 || !t.depends_on.some((d) => reaches(d))) continue;
    const r = find(E, t.depends_on, { id: task.id, policy });
    if (r && !find(E, t.depends_on)) throw refusal(r, `Review ${t.id} covers both and waits, so this amend of ${task.id} was not made (or cancel ${t.id} first)`);
  }
}

module.exports = { check, checkAmend, waitsForMerge };
