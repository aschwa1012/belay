'use strict';
// methods-task-new.cjs — the checks and the one append of task.create (api.md §3) for one task. It is synchronous, so a single
// create is one turn of the owner's event loop; the batch with trees (methods-task-batch.cjs) runs it once per item inside one
// transaction. It calls no git.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const holds = require('./task-holds.cjs');
const { filesOverlap, treeHint } = require('./methods-task-hold.cjs');

// ADR 0072 decision 2, as amended for a work with several reviews: a policy step's verdict review of a task is not made twice. The new row is a
// verdict review depending on exactly one task, and a review of that task already stands: not cancelled, not done, and not yet evaluated (an evaluated
// review that did not pass is a refuted verdict, a finished round, not a standing review, so a second opinion on it is a new review). The step is
// answered with the standing row when the orchestrator made it (its review takes the step's place: PS.duplicate's tie-break), or when an earlier try
// of this very step, or of the same step for the same worker, made it; `existing: true` and a `reason` say nothing of this call was written. A review made by another step is another
// review of the task, and so is every review the orchestrator makes: none of them is swallowed. This runs in the same synchronous turn as the append.
function standingReview(E, caller, acceptance, deps) {
  if (!acceptance || acceptance.verdict !== true || !deps || deps.length !== 1) return null;
  const PS = require('./policy-stamp.cjs');
  if (PS.stepOf(caller) === null) return null;
  const claim = PS.openClaim(E, caller);
  if (claim.trigger_table === 'run') return null; // a further reviewer of a panel (run/review-panel.cjs): an earlier review does not stand for it
  const there = rows.currentAll(E.store, 'task').find((t) => t.run_id === caller.run_id && t.state !== 'cancelled' && t.state !== 'done' && t.results == null
    && t.acceptance && t.acceptance.verdict === true && Array.isArray(t.depends_on) && t.depends_on.length === 1 && t.depends_on[0] === deps[0]
    && (!PS.byPolicy(E.store, 'task', t.id) || PS.madeUnder(E.store, 'task', t.id, claim) || PS.madeForSame(E.store, 'task', t.id, claim)));
  return there ? PS.duplicate(E, caller, 'task', there.id, { ...there, existing: true, reason: `a verdict review of ${deps[0]} already stands as ${there.id}; the spec, files and budget of this call were not written. To get another opinion, cancel it or wait for its verdict` }) : null;
}

// `runTop` is the run's repository, read by the caller when tree_of is given. `own.worktree` is a tree the caller made or inherited.
function one(E, caller, args, own, runTop) {
  const AM = require('./methods-task-amend.cjs');
  if (args.follows_up !== undefined) throw err('E_ARGS', 'task.follows_up is written only by fix_from_review with follow_up: true; a caller cannot set it', { field: 'follows_up' }); // ADR 0064 decision 1
  for (const k of ['acted_by', 'trigger', 'policy_rev']) { // ADR 0072 decision 3: the policy step's stamps are the harness's, never a caller's argument
    if (args[k] !== undefined) throw err('E_ARGS', `task.create: ${k} is written by the core for a policy step; a caller cannot set it`, { field: k, reason: 'harness_only' });
  }
  if (typeof args.spec !== 'string' || !args.spec.trim()) throw err('E_ARGS', 'task.create needs a spec describing the work');
  const filesOwned = args.files_owned == null ? null : args.files_owned;
  if (filesOwned != null && (!Array.isArray(filesOwned) || filesOwned.some(p => typeof p !== 'string'))) {
    throw err('E_ARGS', 'task.files_owned must be an array of worktree-relative path strings');
  }
  // A task made from one stored before a form was refused may carry that task's own (task-shape.cjs).
  const carried = () => [args.repairs, args.tree_of].concat(args.depends_on).filter((x) => typeof x === 'string').map((x) => rows.current(E.store, 'task', x)).filter(Boolean);
  const pattern = filesOwned && require('./task-shape.cjs').ownedError(filesOwned, carried); if (pattern) throw err('E_ARGS', pattern);
  const acceptance = args.acceptance == null ? null : args.acceptance;
  AM.checkAcceptance(acceptance, carried);
  const dependsOn = args.depends_on == null ? null : args.depends_on;
  if (dependsOn != null && (!Array.isArray(dependsOn) || dependsOn.some(d => typeof d !== 'string' || !d))) {
    throw err('E_ARGS', 'task.depends_on must be an array of task ids this task cannot be assigned before');
  }
  if (args.repairs != null && (typeof args.repairs !== 'string' || !args.repairs)) {
    throw err('E_ARGS', 'task.repairs must be the id of the work task this fix task repairs');
  }
  const repairs = args.repairs == null ? null : args.repairs;
  const queries = require('./memory-queries.cjs').check(args.memory_queries, 'task', (code, msg, d) => { throw err(code, msg, d); });
  const id = args.id || require('./task-id.cjs').derive(E, caller, args, own) || rows.newId(); // a task belay makes from another is named after the work (task-id.cjs)
  if (rows.current(E.store, 'task', id)) throw err('E_ARGS', `a task with id ${id} already exists in this store; choose another id, leave id out for a generated one, or pass amend: true to revise its acceptance`, { task_id: id });
  if (args.tree_of != null && own.worktree) throw err('E_ARGS', 'task.create tree_of: this task already inherits a tree');
  const tree = args.tree_of != null ? AM.treeOf(E, args.tree_of, runTop, caller) : own.worktree;

  const deps = dependsOn ? [...new Set(dependsOn)] : null;
  if (deps) {
    for (const dep of deps) {
      if (!rows.current(E.store, 'task', dep)) {
        throw err('E_NOT_FOUND', `task ${id} would depend on ${dep}, which has no row in this store, so nothing could ever mark it done`, { task_id: id, missing_dependency: dep });
      }
    }
    const cycle = require('./methods-task.cjs').findCycle(E.store, id, deps);
    if (cycle) {
      throw err('E_DEPENDENCY_CYCLE', `these dependencies form a cycle, ${cycle.join(' -> ')}, and every task in it would refuse assignment for ever`, { task_id: id, cycle });
    }
  }

  if (acceptance && acceptance.verdict === true && deps && deps.length > 1) require('./review-merge-wait.cjs').check(E, deps); // a review that could never start is refused, with the way out
  const standing = standingReview(E, caller, acceptance, deps);
  if (standing) return standing;
  // A second review of a task that already has one open or holding: the task is held only when every one of them holds (review-state.cjs), and the caller is told.
  let reviewNotice = null;
  if (acceptance && acceptance.verdict === true && deps && deps.length === 1) {
    const others = rows.currentAll(E.store, 'task').filter((t) => t.run_id === caller.run_id && t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && Array.isArray(t.depends_on) && t.depends_on.length === 1 && t.depends_on[0] === deps[0] && (t.state === 'done' || t.results == null));
    const depPlan = (rows.current(E.store, 'task', deps[0]) || {}).policy;
    const listed = require('./review-entries.cjs').entries(depPlan && depPlan.review);
    if (listed.length > 1 && require('./policy-stamp.cjs').stepOf(caller) === null) { // a review made by hand is an extra one beside a list's, unless it is the work of a listed reviewer (run/review-panel.cjs handSatisfied)
      reviewNotice = require('./review-notice.cjs').listNotice(E, caller, rows.current(E.store, 'task', deps[0]), listed, others, { policy: args.policy });
    } else if (others.length) reviewNotice = `task ${deps[0]} now has ${others.length + 1} reviews that must all hold before it is held or merged (${others.map((t) => t.id).join(', ')} and this one)`;
  }

  // ADR 0031 amendment 3: a fix task names its work; core refuses one only past the user's fix_hard_cap (none by default), and past max_fix_rounds the row carries a fix_notice.
  let fixNotice = null, capNotice = null;
  if (repairs) {
    if (!rows.current(E.store, 'task', repairs)) {
      throw err('E_NOT_FOUND', `task ${id} would repair ${repairs}, which has no row in this store`, { task_id: id, missing_repairs: repairs });
    }
    const run = rows.current(E.store, 'run', caller.run_id);
    const HC = require('./hard-cap.cjs');
    const hard = HC.declared(run); // only a cap the user declared refuses; the default one nobody set is a notice below
    // The same limit the derived review reads (review-state.cjs): the lever, else 2 when the run has no hard cap either.
    const cap = run && run.max_fix_rounds != null ? Number(run.max_fix_rounds) : (hard == null ? 2 : null);
    // A chain of fixes counts its rounds on the work it began from (as the derived review reads them), whichever fix a new one names.
    const all = rows.currentAll(E.store, 'task'), byTask = new Map(all.map(o => [o.id, o]));
    const rootOf = (t) => { for (let n = 0; t.repairs && byTask.has(t.repairs) && n < 100; n++) t = byTask.get(t.repairs); return t.id; };
    const root = rootOf(byTask.get(repairs));
    // A fix the plan made for a merge conflict is not a fix round: it has its own bound (conflict-fix.cjs), and the others count as before.
    const CF = require('./conflict-fix.cjs');
    const stateOf = (iid) => { const r = rows.current(E.store, 'integration', iid); return r ? r.state : null; };
    const chain = all.filter(o => o.repairs && !(o.follows_up && o.follows_up.root) && rootOf(o) === root && o.run_id === caller.run_id);
    const claim = require('./policy-stamp.cjs').openClaim(E, caller);
    const conflictFix = !!claim && claim.step === 'fix_conflict';
    const cfIds = CF.conflictIds(E.store, stateOf);
    const conflictUsed = chain.filter(o => cfIds.has(o.id)).length;
    const COF = require('./commit-fix.cjs'), taskOf = (tid) => byTask.get(tid); // the ask to commit a fix is no round either: it completes the round the fix is
    const askIds = COF.fixAskIds(E.store, taskOf), ask = COF.claimAsksFix(claim, taskOf);
    const used = chain.length - conflictUsed - chain.filter(o => askIds.has(o.id)).length;
    if (ask) { /* no cap and no notice: it is asked once per fix (run/policy-rounds.cjs) */ } else if (conflictFix) {
      const bound = CF.maxOf(run);
      if (conflictUsed >= bound) fixNotice = `task ${root} now has ${conflictUsed + 1} conflict fix task${conflictUsed === 0 ? '' : 's'} in this run, past max_conflict_rounds ${bound}`;
    } else if (hard != null && used >= hard) {
      throw err('E_FIX_ROUNDS', `task ${root} already has ${used} fix task${used === 1 ? '' : 's'} and this run's fix_hard_cap is ${hard}${run.fix_hard_cap_source ? ` (${run.fix_hard_cap_source})` : ''}; no further fix task can be created for it in this run, and nothing was written`, { task_id: id, repairs, root, fix_rounds_used: used, fix_hard_cap: hard, fix_hard_cap_source: run.fix_hard_cap_source || null });
    }
    if (!conflictFix && !ask) capNotice = HC.noticeFor(run, root, used); // past the default hard cap nobody set: the fix is made, the fact is shown
    if (!conflictFix && !ask && cap != null && used >= cap) fixNotice = `task ${root} now has ${used + 1} fix task${used === 0 ? '' : 's'} in this run, past max_fix_rounds ${cap}`;
  }

  if (own.follows_up) require('./methods-follow-up.cjs').checkCap(E, caller, id, own.follows_up, own.worktree && own.worktree.inherited_from != null ? own.worktree : null); // ADR 0064 decision 5: its own cap, never a fix round

  const plan = require('./policy-plan.cjs').forCreate(rows.current(E.store, 'run', caller.run_id), args, { repairs, follows_up: own.follows_up, acceptance }); // ADR 0071: checked before the append, so a refused plan writes nothing
  require('./review-share.cjs').refuseClash(E.store, caller.run_id, plan.policy);
  require('./build-share.cjs').refuse(rows.currentAll(E.store, 'task').filter((o) => o.run_id === caller.run_id), id, plan.policy); // a spawn id two tasks both name, or one share label with unlike settings
  require('./plan-worker-ids.cjs').refuse(E.store, caller.run_id, plan.policy, args.policy); // a spawn id a worker of another run has
  let overlaps = [];
  if (filesOwned && filesOwned.length) {
    // ADR 0046 decision 1: only a task that holds its files (its run is live) can refuse this one. ADR 0059 decision 4: a new
    // task has no tree yet, so it is judged as shared, and only a holder in the shared tree refuses it; one in its own
    // worktree is reported in `overlaps`.
    // A holder this task depends on (directly or through others) is ordered before it: this task cannot be assigned until that one is done, so they are never worked together and it is no clash.
    const ordered = holds.dependencyClosure(E.store, deps);
    // A holder nobody works yet whose plan spawns its builder is cut its own tree when it is built, and so is this task when its plan
    // spawns too (or it has a tree): neither writes in the shared tree, so they are no clash. Activation stays strict, and a build by a named worker cuts no tree.
    const ownTree = !!tree || !!(!repairs && plan.policy && plan.policy.build && plan.policy.build.spawn);
    const scan = holds.scanOverlaps(E.store, filesOwned, null, undefined, tree ? holds.treeOf(E.store, { worktree: tree }, null) : undefined) // an inherited tree is its own
      .filter((c) => !ordered.has(c.task.id) && !(ownTree && holds.idleBuildsInOwnTree(E.store, c.task)));
    const first = scan.find((c) => c.same_tree);
    if (first) throw filesOverlap(first, treeHint(E.store, null));
    overlaps = holds.acrossTrees(scan);
  }

  const planNotice = repairs && plan.policy && plan.policy.build ? 'the plan does not build a task that repairs another, so policy.build is not used: assign it with task_assign. The policy stated here replaces the plan of the work for this fix: name re_review and fix in it if it should be re-reviewed and sent back on a failed check; it is merged with its work under the plan of the work' : null; // the build gate is `!repairs` (policy-exec.cjs)
  // A fix task with no lines of its own carries the lines of the work it repairs.
  const lines = queries.length ? queries : (repairs && (rows.current(E.store, 'task', repairs) || {}).memory_queries) || null;
  const t = Date.now();
  const budget = require('./run-budget.cjs').taskLimit(E, caller, args); // dollar limit, checked before the append; null when none (the run process is told after the write: run-budget noteRows)
  const row = rows.append(E.store, 'task', {
    id, run_id: caller.run_id, spec: args.spec, acceptance, files_owned: filesOwned, state: 'open', ...(budget ? { budget_usd: budget } : {}),
    results: null, depends_on: deps, repairs, ...(lines && lines.length ? { memory_queries: lines } : {}), ...plan, ...(tree ? { worktree: tree } : {}), ...(own.answers ? { answers: own.answers } : {}), ...(own.follows_up ? { follows_up: own.follows_up } : {}), ...(args.base != null ? { base: require('./methods-worktree.cjs').baseArg(args.base) } : {}),
  }, E.writtenBy(caller), t);
  E.noteWrite();
  return overlaps.length || fixNotice || capNotice || planNotice || reviewNotice ? { ...row, ...(overlaps.length ? { overlaps } : {}), ...(fixNotice ? { fix_notice: fixNotice } : {}), ...(capNotice ? { cap_notice: capNotice } : {}), ...(planNotice ? { plan_notice: planNotice } : {}), ...(reviewNotice ? { review_notice: reviewNotice } : {}) } : row;
}

module.exports = { one };
