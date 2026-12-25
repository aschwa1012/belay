'use strict';
// methods-task-amend.cjs — two ways task.create meets work that drifted off the straight path (ADR 0061): `amend: true` revises a
// task's acceptance (and spec) as a new row of the same task, and `tree_of` gives a new task another task's recorded tree, the
// way a conflict fix is worked where the conflict is. The acceptance shape both paths share is checked here too.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');

// task.acceptance as task.create admits it; throws E_ARGS, nothing written. `carried`: the tasks a new one is made from (task-shape.cjs).
function checkAcceptance(acceptance, carried) {
  if (acceptance != null && (typeof acceptance !== 'object' || Array.isArray(acceptance))) {
    throw err('E_ARGS', 'task.acceptance must be an object with optional commands and files_within_owned');
  }
  const commands = require('./task-shape.cjs').commandsError(acceptance, carried); if (commands) throw err('E_ARGS', commands);
  const handoffShape = acceptance ? require('./handoff-check.cjs').shapeError(acceptance.handoff) : null; // ADR 0058 decision 6
  if (handoffShape) throw err('E_ARGS', handoffShape);
  const retries = require('./evaluate.cjs').retriesError(acceptance); if (retries) throw err('E_ARGS', retries); // ADR 0060 decision 2
  if (acceptance && acceptance.verdict !== undefined && acceptance.verdict !== true) {
    throw err('E_ARGS', 'task.acceptance.verdict must be true or absent: a review task is judged from a worker\'s handed-back verdict');
  }
}

// ADR 0061 section 1: an amend revises what decides the task is done, nothing else. Its files, dependencies, repairs, base and
// tree stay as created, so a field beside these is refused when it would change, and ignored when it repeats the task's own value.
const AMEND_FIELDS = new Set(['id', 'amend', 'spec', 'acceptance', 'policy', 'view']);
const ROW_FIELDS = ['files_owned', 'depends_on', 'repairs', 'base']; // the fields a task row holds to compare a repeated value against
// depends_on and files_owned are sets: the same members in another order repeat the task's own value.
const SETS = new Set(['depends_on', 'files_owned']);
const norm = (v, k) => (v == null || (Array.isArray(v) && v.length === 0) ? null : JSON.stringify(SETS.has(k) && Array.isArray(v) ? [...new Set(v)].sort() : v));

// task.create { id, amend: true, acceptance, spec? } -> the task row as amended. The old acceptance (and spec, when it changes)
// is kept in `amended: [{ at, by, acceptance, spec? }]`, and the last results stay, marked `stale`, so no check run under the
// old acceptance reads as current. Refused on done (final), on cancelled, while a lease is unreleased (the holder works to the
// acceptance it was given) and while an evaluation of the task runs (it reads the acceptance it started with).
async function amend(E, caller, args) {
  if (args.amend !== true) throw err('E_ARGS', 'task.create amend must be true or absent');
  if (typeof args.id !== 'string' || !args.id) throw err('E_ARGS', 'task.create amend needs the id of the task whose acceptance or policy it revises');
  const planOnly = args.acceptance == null && args.policy !== undefined; // ADR 0071 decision 4: the plan is revised alone, at any state a step could still come from
  if (args.acceptance == null && !planOnly) throw err('E_ARGS', 'task.create amend needs the acceptance that replaces the one it has, or a policy', { task_id: args.id });
  if (args.acceptance != null) checkAcceptance(args.acceptance);
  if (args.spec !== undefined && (typeof args.spec !== 'string' || !args.spec.trim())) throw err('E_ARGS', 'task.create amend: spec, when given, must describe the work');
  let covered = null; // what the amend did with the task's covered_by_run_checks (acceptance-scope.cjs), told in the answer
  const out = E.store.tx(() => {
    const task = rows.current(E.store, 'task', args.id);
    if (!task) throw err('E_NOT_FOUND', `no task row exists for ${args.id}, so there is nothing to amend; leave amend out to create it`, { task_id: args.id });
    require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, task); // a live run's task is that run's
    // A field beside the revision that repeats the task's own value is a no-op; one that would change it is refused, by name.
    const extra = Object.keys(args).filter((k) => args[k] !== undefined && !AMEND_FIELDS.has(k) && !(ROW_FIELDS.includes(k) && norm(args[k], k) === norm(task[k], k)));
    if (extra.length) throw err('E_ARGS', `task.create amend revises acceptance, spec and policy only; ${extra.join(', ')} cannot change on an existing task`, { task_id: args.id, fields: extra });
    if (task.state === 'cancelled') throw err('E_ARGS', `task ${task.id} was cancelled, which is final; create a new task to do the work`, { task_id: task.id, state: 'cancelled' });
    const plan = args.policy === undefined ? null : require('./policy-plan.cjs').forAmend(rows.current(E.store, 'run', caller.run_id), task, args.policy); // checked before any write
    if (plan) require('./review-merge-wait.cjs').checkAmend(E, task, plan.policy); // a plan that would deadlock an open review over several tasks is refused
    if (plan) require('./review-share.cjs').refuseClash(E.store, caller.run_id, plan.policy);
    if (plan) require('./build-share.cjs').refuse(rows.currentAll(E.store, 'task').filter((o) => o.run_id === caller.run_id), task.id, plan.policy);
    if (plan) require('./plan-worker-ids.cjs').refuse(E.store, caller.run_id, plan.policy, args.policy, task.policy); // a spawn id a worker of another run has
    if (planOnly) {
      if (args.spec !== undefined && args.spec !== task.spec) throw err('E_ARGS', 'task.create amend: a spec changes with an acceptance; a policy-only amend revises the plan alone', { task_id: task.id, fields: ['spec'] });
      const row = rows.append(E.store, 'task', { ...task, ...plan, acted_by: null, trigger: null }, E.writtenBy(caller), Date.now());
      // A plan taken away cannot undo a step already claimed on the task: say so, rather than answer as if nothing could still happen.
      const started = args.policy === null ? E.store.p("SELECT seq, step FROM policy_step WHERE task_id = ? AND outcome = 'started' ORDER BY seq").all(task.id) : [];
      return started.length ? { ...row, plan_steps_in_flight: started.map((s) => ({ seq: s.seq, step: s.step })), plan_note: `the plan takes no further step on ${task.id}, but ${started.length === 1 ? 'a step was' : 'steps were'} already started (${started.map((s) => `${s.step} #${s.seq}`).join(', ')}) and may still finish; what it makes is yours to handle` } : row;
    }
    if (task.state === 'done') throw err('E_TASK_DONE', `task ${task.id} is done, and done is final; its acceptance cannot change under it. Create a new task to redo the work`, { task_id: task.id, state: 'done' });
    const l = rows.currentLeaseForTask(E.store, task.id);
    if (l && l.released_at == null) {
      throw err('E_PRECONDITION', `task ${task.id} is held by ${l.holder_role} ${l.holder} on lease ${l.id}, who works to the acceptance it was given; amend it once the lease is released`, { task_id: task.id, lease_id: l.id, holder: l.holder, holder_role: l.holder_role });
    }
    // A review is a review because its acceptance carries verdict: true (review-state isReview); an amend keeps the task's kind.
    const isReview = (a) => !!(a && a.verdict === true);
    if (isReview(args.acceptance) !== isReview(task.acceptance)) {
      throw err('E_ARGS', `task ${task.id} is ${isReview(task.acceptance) ? 'a review (acceptance.verdict: true)' : 'not a review'}, and an amend cannot change that; create a new task for other work`, { task_id: task.id, field: 'acceptance.verdict' });
    }
    const EC = require('./evaluate-cancel.cjs');
    const queued = EC.queuedFor(task.id);
    if (queued) { // it has not started: the acceptance it will read is still the current one, so it is named as waiting, not as running
      throw err('E_BUSY', `task ${task.id} has an evaluation waiting for a slot behind ${queued.ahead} other${queued.ahead === 1 ? '' : 's'} (max_parallel_evaluations); it would read the acceptance as it is now. Amend once that evaluation has run or been refused after its wait, and retry then`, { op: 'evaluate', task_id: task.id, queued: true, ahead: queued.ahead });
    }
    const running = EC.runningFor(task.id);
    if (running) {
      throw err('E_BUSY', `task ${task.id} is being evaluated against its current acceptance; amend it once that result has landed (retry then)`, { op: 'evaluate', task_id: task.id, running });
    }
    const t = Date.now(), by = E.writtenBy(caller);
    const spec = args.spec !== undefined && args.spec !== task.spec ? args.spec : null;
    const was = { at: t, by, acceptance: task.acceptance, ...(spec ? { spec: task.spec } : {}) };
    const amended = [...(Array.isArray(task.amended) ? task.amended : []), was];
    const results = task.results && typeof task.results === 'object' ? { ...task.results, stale: 'acceptance amended' } : task.results;
    // Commands this task dropped as covered by the run's merge checks stay on it through an amend unless the new acceptance names its own list: a replaced acceptance must not make them run nowhere.
    const had = Array.isArray(task.acceptance && task.acceptance.covered_by_run_checks) ? task.acceptance.covered_by_run_checks : [];
    const named = args.acceptance && args.acceptance.covered_by_run_checks !== undefined;
    const label = (list) => require('./check-dedup.cjs').labels(list.filter((c) => c && Array.isArray(c.argv)), 100);
    if (had.length) covered = named ? { covered_by_run_checks_discarded: label(had) } : { covered_by_run_checks_kept: label(had) };
    const acceptance = had.length && !named ? { ...args.acceptance, covered_by_run_checks: had } : args.acceptance;
    return rows.append(E.store, 'task', { ...task, acceptance, ...(spec ? { spec } : {}), amended, results, ...(plan || {}), acted_by: null, trigger: null }, by, t);
  });
  E.noteWrite();
  const UN = require('./amended-unchecked.cjs');
  return { ...out, ...covered, ...(!planOnly && UN.is(out) ? { not_checked: UN.answer(out) } : {}) };
}

// ADR 0061 section 2: `tree_of` names a task whose recorded tree the new task is worked in, exactly as task.fixFromReview gives
// a fix the judged task's tree. A removed tree is not given. A conflict fix made this way does not use `repairs`, so it spends no
// fix round; its own `base` (task.create base) is the base its evaluations default to.
// `runTop` is the run's repository (runRepo): a tree in another repository is the operator's to name (task.worktreeCreate's repoOf).
function treeOf(E, id, runTop, caller) {
  if (typeof id !== 'string' || !id) throw err('E_ARGS', 'task.create tree_of must be the id of a task whose worktree the new task is worked in');
  const src = rows.current(E.store, 'task', id);
  if (!src) throw err('E_NOT_FOUND', `task.create tree_of names ${id}, which has no row in this store`, { tree_of: id });
  if (caller) require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, src); // a live run's tree is that run's
  const rec = require('./methods-worktree.cjs').inheritable(src);
  if (!rec) throw err('E_PRECONDITION', `task ${id} has no worktree${src.worktree && src.worktree.removed_at ? ' (it was removed)' : ''}, so there is no tree to work the new task in`, { tree_of: id });
  if (!require('./git.cjs').samePath(rec.repo, runTop)) {
    throw err('E_ROLE', `task.create tree_of: task ${id}'s worktree is in ${rec.repo}, not this run's repository (${runTop}); another repository is the operator's to name`, { tree_of: id, repo: rec.repo, run_repo: runTop });
  }
  return { ...rec, inherited_from: rec.inherited_from || src.id };
}

// Where a task made with `tree_of` and no `base` starts: the newest commit in the tree that finished work on its branch was judged on, so that work's files
// are not charged to the new task. Never the head itself: a cancelled task's commits, or commits nobody judged, stay the new task's to answer for, since
// its merge takes them. Finished work is a start only when it is merged or its review holds: neither can be taken back. A review still open or refuted, or a
// plan, can be withdrawn after the new task is made, and its merge would then take work nobody looked at. -> the arguments, with `base` when one is found.
// A task a policy step makes states its own base or keeps the tree's, and a review is judged on its verdict: both are left as they are.
async function withBase(E, caller, args) {
  if (typeof args.tree_of !== 'string' || args.base != null || (args.acceptance && args.acceptance.verdict === true)) return args;
  if (require('./policy-stamp.cjs').stepOf(caller) !== null) return args;
  const src = rows.current(E.store, 'task', args.tree_of);
  const rec = src && require('./methods-worktree.cjs').active(src);
  if (!rec || !rec.branch || !rec.base_sha) return args;
  const J = require('./judged.cjs'), TD = require('./task-derived.cjs');
  const ctx = TD.context(E);
  const settled = J.onBranch(E, src).filter((t) => {
    if (t.acceptance && t.acceptance.verdict === true) return false;
    const d = TD.of(t, ctx);
    return (d.review && d.review.state === 'holds') || (d.integration && d.integration.state === 'merged');
  }).map(J.judgedOf);
  if (!settled.length) return args;
  const trees = new Set(settled.map((j) => j.tree).filter(Boolean)), heads = new Set(settled.filter((j) => !j.tree).map((j) => j.head)); // as judged.cjs commitOf: the content, or an old row's head
  const log = await require('./git.cjs').run(rec.path, ['log', '--topo-order', '--format=%H %T', 'HEAD', `^${rec.base_sha}`, '--']);
  const hit = log.ok ? log.stdout.split('\n').map((l) => l.trim().split(' ')).find(([sha, tree]) => heads.has(sha) || trees.has(tree)) : null; // not readable: the tree's own base, as before
  return hit ? { ...args, base: hit[0] } : args;
}

// The run's repository for a tree_of check, read before task.create reads anything else (it runs git).
const runRepo = (E, caller) => require('./methods-worktree.cjs').repoOf(E, caller, undefined, 'task.create tree_of');

module.exports = { amend, treeOf, withBase, runRepo, checkAcceptance };
