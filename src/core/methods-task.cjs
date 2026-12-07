'use strict';
// methods-task.cjs — tasks and leases (api.md §3, ADR 0010 §4). The authority order is operator,
// orchestrator, worker, and it lives here rather than in a prompt: a worker can only renew or release a
// lease it holds, and its identity is `caller.worker_id`, which came from argv. A lease coordinates
// ownership; it never authorises a side effect.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const { DEFAULT_LEASE_TTL_MS, TASK_STATES } = require('./schema.cjs');
const { runAcceptance, ACCEPTANCE_BUDGET_MS } = require('./evaluate.cjs');
const holds = require('./task-holds.cjs');
const PS = require('./policy-stamp.cjs'); // ADR 0072: who took a step, and the one-trigger rule
const LHD = require('./lease-holder-dead.cjs'); // ADR 0026 amendments 1 and 2
const derived = require('./task-derived.cjs');
const { filesOverlap, treeHint, runNotLive, resolveOwner, assertNotOwnReview } = require('./methods-task-hold.cjs');

// ADR 0025 decision 1: the most a worker may hand back on release, serialized.
const HANDOFF_MAX_BYTES = 4096;

// build step 6e-4: 'paused' dropped — a parked worker is not live, so task.assign refuses it E_WORKER_NOT_LIVE.
const LIVE_WORKER_STATES = new Set(['starting', 'running', 'idle']);

function ttlFrom(args) {
  const n = Number(args && args.ttl_ms);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LEASE_TTL_MS;
}

const dependsOf = (task) => (Array.isArray(task && task.depends_on) ? task.depends_on : []);

const { findCycle } = require('./task-cycle.cjs'); // ADR 0013 §1: the acyclicity walk over depends_on

async function create(E, caller, args, own = {}) {
  if (args.tasks === null || args.worktree === null) { const { tasks, worktree, ...rest } = args; args = { ...rest, ...(tasks === null ? {} : { tasks }), ...(worktree === null ? {} : { worktree }) }; } // null is absent (ADR 0062) // own: core-internal, task.fixFromReview's inherited worktree and answered reviews; no tool reaches it
  if (args.preview !== undefined) { // a dry run: what the create would do, written nowhere (task-preview.cjs)
    const { preview, ...rest } = args;
    if (typeof preview !== 'boolean') throw err('E_ARGS', 'task.create preview must be true or false', { field: 'preview' });
    if (preview) return require('./task-preview.cjs').run(E, caller, rest, own);
    args = rest;
  }
  if (args.tasks !== undefined || (args.worktree != null && args.worktree !== false)) return require('./methods-task-batch.cjs').createWithTrees(E, caller, args, own); // ADR 0062: trees first, then every row in one transaction
  const AM = require('./methods-task-amend.cjs'); // ADR 0061: amend revises an existing task; tree_of gives a new one another's tree
  if (args.amend !== undefined && args.amend !== false) {
    const amended = await AM.amend(E, caller, args);
    // A plan set or changed later: say what the plan now spawns for this task, as a create does.
    return args.policy !== undefined ? { ...amended, agents: require('./task-agents.cjs').of(E.store, [amended], amended.run_id) } : amended;
  }
  const runTop = args.tree_of != null ? await AM.runRepo(E, caller) : null; // the only await: everything below is one turn
  if (args.tree_of != null && typeof args.tree_of === 'string') { const src = rows.current(E.store, 'task', args.tree_of); if (src) await require('./methods-worktree.cjs').assertTreeListed(src); } // a tree the sweep was cut inside is not handed out
  const made = require('./methods-task-new.cjs').one(E, caller, args, own, runTop);
  require('./run-budget.cjs').noteRows(E, caller, made); // the run process learns of a task limit once the row is written
  return require('./task-schedule.cjs').annotate(E, made); // when it can start and what runs beside it (F43)
}

// The dependency gate shared by task.assign and task.evaluate: only `done` opens it (ADR 0013 §1, ADR 0030 decision 2).
function assertDependenciesDone(E, task) {
  for (const dep of dependsOf(task)) {
    const d = rows.current(E.store, 'task', dep);
    if (!d) throw err('E_NOT_FOUND', `task ${task.id} depends on ${dep}, which has no row in this store`, { task_id: task.id, missing_dependency: dep });
    if (d.state === 'done') continue;
    const dl = rows.currentLeaseForTask(E.store, dep);
    const held = dl && !dl.released_at ? `${dl.holder_role} ${dl.holder}` : 'no one';
    if (refutedReview(d)) {
      throw err('E_DEPENDENCY_OPEN', `task ${task.id} depends on task ${dep}, a review whose last evaluation returned refuted; it is not done unless it is re-judged and holds. A fix task depends on the work it fixes, never on the review`,
        { task_id: task.id, blocked_by: dep, dependency_state: d.state, dependency_verdict: 'refuted', holder: dl && !dl.released_at ? dl.holder : null, holder_role: dl && !dl.released_at ? dl.holder_role : null });
    }
    if (d.state === 'cancelled') { // cancelled is final, and depends_on cannot change on an existing task: the exit is a new task without the dependency
      throw err('E_DEPENDENCY_OPEN', `task ${task.id} depends on task ${dep}, which was cancelled and never becomes done; cancel task ${task.id} (task_cancel) and create it again without ${dep}`,
        { task_id: task.id, blocked_by: dep, dependency_state: d.state, holder: null, holder_role: null });
    }
    throw err('E_DEPENDENCY_OPEN', `task ${task.id} depends on task ${dep}, which is ${d.state} and held by ${held}; assign this task again once ${dep} is done`,
      { task_id: task.id, blocked_by: dep, dependency_state: d.state, holder: dl && !dl.released_at ? dl.holder : null, holder_role: dl && !dl.released_at ? dl.holder_role : null });
  }
}

const SPAWN_THERE = "a worker cannot change its directory once it runs, so spawn a worker in the task's worktree";

// A Codex worker is one process per turn (ADR 0019): between turns its row is `idle` and the process of the last turn has exited by design. That is the resting state
// while the run's adapter, which resumes it with a message, answers; with the adapter gone nothing will resume it, so the exemption ends with it.
const codexResting = (E, worker) => worker.substrate === 'codex' && worker.state === 'idle' && (() => { const r = rows.current(E.store, 'run', worker.run_id); return !!r && Number.isInteger(Number(r.adapter_pid)) && require('./lock.cjs').pidAlive(Number(r.adapter_pid)); })();

// `pre.identity`: the liveness snapshot of the named worker, taken by a caller that goes on to grant in the same synchronous turn (task.fixFromReview with worker_id).
async function assign(E, caller, args, pre = {}) {
  if (args.check_only !== undefined && typeof args.check_only !== 'boolean') throw err('E_ARGS', 'task.assign check_only must be a boolean');
  const checkOnly = args.check_only === true;
  if (!args.task_id || (!checkOnly && !args.worker_id)) throw err('E_ARGS', 'task.assign needs a task_id and a worker_id');
  if (args.worktree !== undefined && (!checkOnly || !args.worktree || typeof args.worktree !== 'string')) throw err('E_ARGS', 'task.assign worktree is the directory a spawn will run in, a non-empty string, and only with check_only');
  if (args.substrate !== undefined && (!checkOnly || !['claude-code', 'codex'].includes(args.substrate))) throw err('E_ARGS', "task.assign substrate is 'claude-code' or 'codex', the substrate a spawn will run, and only with check_only");
  PS.openClaim(E, caller); // a policy step's claim must be open before anything is read or written for it
  const state = { standing: false, snapAt: null }; // standing: the step's lease already stands (ADR 0072 decision 2), nothing is written; snapAt: ADR 0054 amendment 1, a review's worktree, decided inside the transaction and snapshotted after it commits

  // Every read this decision rests on happens inside the same BEGIN IMMEDIATE as the two writes it
  // authorises. Read outside it and the operator's take-control, or the worker's death, can land between
  // the check and the write, so the refusal that was computed is not the state that is committed: the
  // grant would be made against a store that no longer says what it said. The lease row and the task
  // row are one effect for the same reason — a granted lease on a task still `open`, or a released lease
  // on a task still `assigned`, is a state the contract has no name for (ADR 0002 §4).
  // A worker's pid must run as the process its row records (ADR 0039); the transaction below is synchronous, so the snapshot comes first, from a read in a transaction of its own.
  const identity = pre.identity || await require('./live-as.cjs').prepare(require('./live-as.cjs').pairsOf(checkOnly ? null : E.store.tx(() => rows.current(E.store, 'worker', args.worker_id))));
  if (!pre.identity) await PS.pause('assign.beforeTx', { task_id: args.task_id, worker_id: args.worker_id, policy_step: PS.stepOf(caller) });
  const out = E.store.tx(() => assignTx(E, caller, args, { checkOnly, identity, state }));
  if (!checkOnly && !state.standing) E.noteWrite();
  return state.snapAt ? require('./review-tree.cjs').afterGrant(E, caller, out, state.snapAt) : !checkOnly && !state.standing ? require('./work-lease-tree.cjs').afterGrant(E, caller, out) : out; // a work lease snapshots the run's other trees (proposed ADR 0092)
}

// The grant, synchronous: every read it rests on and both writes (the lease, the task row) belong to the transaction the caller opened. task.assign runs it alone; task.fixFromReview runs it in the
// transaction that writes the fix, so the fix exists leased or not at all and no other call can see it open.
function assignTx(E, caller, args, { checkOnly, identity, state }) {
    const task = rows.current(E.store, 'task', args.task_id);
    if (!task) throw err('E_NOT_FOUND', `no task row exists for ${args.task_id}`, { task_id: args.task_id });

    // `done` is written only by task.evaluate with executable evidence (api.md §2) and it opens every
    // dependent's gate. Re-assigning it would un-earn it silently, so it is refused before anything is
    // written; redoing finished work is a new task.
    if (task.state === 'done') {
      throw err('E_TASK_DONE', `task ${args.task_id} is done, and done is written only by task.evaluate; assigning it would un-earn it and reopen its dependents' gate, so create a new task to redo the work`, { task_id: args.task_id, state: 'done' });
    }
    if (task.state === 'cancelled') throw err('E_ARGS', `task ${args.task_id} was cancelled, which is final; create a new task to do the work`, { task_id: args.task_id, state: 'cancelled' });

    const old = rows.currentLeaseForTask(E.store, args.task_id);
    if (old && !old.released_at && old.holder_role === 'operator') {
      throw err('E_OPERATOR_HOLDS', `the operator holds lease ${old.id} on task ${args.task_id} and has not released it, and take-control outranks the orchestrator`, { task_id: args.task_id, lease_id: old.id, holder: old.holder });
    }
    require('./operator-pause-holds.cjs').refuseIfOperatorPaused(E, caller, task, old, args.worker_id); // a task of a worker the operator paused stays with it
    // The dependency gate is a property of the task, so it is checked before the worker is looked at:
    // whichever worker was named, an open dependency is the answer, and the refusal names what would
    // clear it (ADR 0013 §1). Only `done` opens the gate, and `done` is earned by executable evidence
    // (api.md §2), so a worker cannot talk its way past this by saying it finished.
    // Cross-run guards first: a standing lease below must not answer another run's ask as success.
    require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, task); // a live run's task is that run's: no move of it or its lease by another run
    const worker = checkOnly ? null : rows.current(E.store, 'worker', args.worker_id);
    require('./worker-run-guard.cjs').refuseOtherRunWorker(E, caller, worker); // a live run's worker is that run's: no lease on another run's work
    // One trigger, one step: a worker's lease on this task that a policy step granted answers the orchestrator that asks for the same
    // worker, and any live worker lease answers a policy step (the orchestrator's stands, or the policy's own: PS.duplicate). A task the
    // orchestrator hands to another worker than the policy chose is the orchestrator's reassignment, and goes on below.
    const live = old && !old.released_at && old.holder_role === 'worker' && (old.expires_at == null || old.expires_at >= Date.now());
    if (live && !checkOnly && (PS.stepOf(caller) !== null || (old.holder === args.worker_id && PS.byPolicy(E.store, 'lease', old.id)))) {
      state.standing = true;
      return PS.duplicate(E, caller, 'lease', old.id, { task, old_lease: null, new_lease: old, paused_worker: null, existing: true });
    }
    assertDependenciesDone(E, task);
    assertNotOwnReview(E.store, task, args.worker_id); // with check_only too, when the spawn names its worker id

    // ADR 0046 decision 1: assigning makes a task hold its files, so another holding task, in any run, that overlaps them
    // refuses it. Inside one live run create already refused the overlap, so this fires for a re-attached run only: a task
    // of a run that came back to life after this task's run did yields, so the run live now keeps the paths.
    // The hold belongs to a live run: a task whose own run has ended is taken over by the run of the worker that takes it
    // (the calling orchestrator's run for a check_only), and is refused when no live run can own it.
    // ADR 0058 amendment 1: a worker runs in one directory for its whole life, so a task with its own worktree goes only to a
    // worker that runs there. A check_only call checks the directory the spawn will run in, when it names one. Checked before
    // the hold, so a worker in the wrong tree is told that, not a hold's remedy (ADR 0059).
    // Proposed ADR 0089 piece 2: a Claude Code worker takes a task in a tree by the tree's work lease (tree-lease.cjs); Codex: folder rule, then the same lease check.
    const TL = require('./tree-lease.cjs');
    if (checkOnly && (args.worktree !== undefined || args.substrate === 'claude-code')) TL.assertTree(E, task, { id: args.worker_id, worktree: args.worktree, substrate: args.substrate, what: "the spawn's worktree" }, { SPAWN_THERE });
    if (worker) TL.assertTree(E, task, { id: worker.id, worktree: worker.worktree, substrate: worker.substrate, what: `worker ${args.worker_id}'s worktree` }, { SPAWN_THERE });
    // ADR 0059: the tree the task will be worked in is the worker's, or for a check_only the spawn's directory when it names one.
    const taker = checkOnly ? (typeof args.worktree === 'string' && args.worktree ? { id: args.worker_id, worktree: args.worktree } : null) : worker;
    // A task that owns files moves to the run of the worker that takes it, and a move is a new claim: every overlapping holder refuses it.
    const overlaps = []; // ADR 0059 decision 3: the overlaps with tasks in other trees, which do not refuse
    const ownerRun = resolveOwner(E.store, task, checkOnly ? (caller.role === 'orchestrator' ? caller.run_id : null) : (worker && worker.run_id), taker, overlaps);
    const reported = overlaps.length ? { overlaps } : {};

    // ADR 0030 decision 4: the task-side checks above are the whole of a check_only call; it writes nothing.
    if (checkOnly) return { assignable: true, task_id: task.id, ...reported };

    if (!worker) throw err('E_WORKER_NOT_LIVE', `no worker row exists for ${args.worker_id}, so it cannot hold a lease`, { worker_id: args.worker_id });
    if (!LIVE_WORKER_STATES.has(worker.state)) {
      throw err('E_WORKER_NOT_LIVE', `worker ${args.worker_id} is in state ${worker.state} and only starting, running or idle can be assigned a task`, { worker_id: args.worker_id, state: worker.state });
    }
    // Build step 6a-2, ADR 0010 amendment 1: liveness is derived, never self-reported (invariant 4). A
    // `starting`/`running`/`idle` row is only a claim; an actual dead pid behind it is not assignable,
    // however fresh the state word looks. A row with no pid yet at all (`worker.pid == null`) is a
    // different, legitimate fact, not a dead one: src/run/manager.cjs writes the `starting` row and
    // calls task.assign before the launch has a pid to report — only `worker.write`'s own `running`
    // check treats a pid as required, and this must not narrow that.
    // A Codex worker between turns is not a dead pid (codexResting above).
    if (worker.pid != null && !codexResting(E, worker) && !identity.runsAs(worker.pid, worker.pid_created)) {
      throw err('E_WORKER_NOT_LIVE', `worker ${args.worker_id} claims state ${worker.state} but its pid ${worker.pid} is dead`,
        { worker_id: args.worker_id, state: worker.state, pid: worker.pid, pid_alive: false });
    }


    // Build step 6a-2, design item 1: a lease belongs to its task's run, never the caller's — an
    // operator writing from the CLI (run_id 'cli') must not produce a lease no run's store.diff can see.
    const t = Date.now(), by = E.writtenBy(caller);
    const lease = rows.append(E.store, 'lease', {
      id: rows.newId(), task_id: args.task_id, run_id: ownerRun, holder: args.worker_id,
      holder_role: 'worker', granted_at: t, expires_at: t + ttlFrom(args), ttl_ms: ttlFrom(args), released_at: null,
      supersedes: old ? old.id : null,
    }, by, t);
    state.snapAt = require('./review-tree.cjs').grantTarget(E.store, task, worker);
    const row = rows.append(E.store, 'task', { ...task, run_id: ownerRun, state: 'assigned' }, by, t);
    return { task: row, old_lease: old, new_lease: lease, paused_worker: null, ...reported };
}

// ADR 0030 decision 2: a review task whose current evaluation carries an executable verdict check that failed.
function refutedReview(d) {
  if (!d || !d.acceptance || d.acceptance.verdict !== true || (d.results && d.results.stale)) return false; // stale: judged under an amended acceptance
  const checks = d.results && Array.isArray(d.results.checks) ? d.results.checks : [];
  return checks.some(c => c && c.kind === 'verdict' && c.executable === true && c.passed === false);
}

// ADR 0076 decision 4: a worker is not shown the plan belay holds for its task (it is data for the run's executor, not for the worker).
const forRole = (caller, t) => { if (!caller || caller.role !== 'worker') return t; const { policy, policy_rev, last_lease, ...rest } = t; return rest; }; // a worker needs neither the plan nor who held a task's released lease: its answers stay what they were

function view(E, task, liveness, ctx) {
  const t = Date.now();
  const l = rows.currentLeaseForTask(E.store, task.id);
  let lease = null, holderPidAlive = null;
  if (l && !l.released_at) {
    lease = { id: l.id, holder: l.holder, holder_role: l.holder_role, granted_at: l.granted_at, ttl_ms: l.ttl_ms, expires_at: l.expires_at, expired: l.expires_at != null && Number(l.expires_at) < t };
    if (l.holder_role === 'worker' && l.holder) {
      const w = rows.current(E.store, 'worker', l.holder);
      holderPidAlive = w ? pidAlive(w.pid) : false; if (lease.expired && require('./lease-held.cjs').heldThroughExpiry(l, task, w, holderPidAlive)) lease.held_through_expiry = true; // still its running, live holder's (lease-held.cjs): the plan reads it as held until renewed
    }
  }
  // The newest lease, when it is released: who held it last and how it ended (lease stays null). A task given to another worker and handed back, finished or cancelled reads
  // lease: null alone, which cannot say whether the worker that asks was its last holder.
  const lastLease = l && l.released_at ? { last_lease: { id: l.id, holder: l.holder, holder_role: l.holder_role, granted_at: l.granted_at, released_at: l.released_at, reason: l.released_reason || null } } : {};
  const ck = rows.lastCheckpoint(E.store, task.id);
  const h = holds.holdOf(task, liveness || holds.runLiveness(E.store));
  const { integration, review, conflict_fix, fix_default_cap, fix_past_default_cap } = derived.of(task, ctx || derived.context(E)); // beside `state`, derived on every read (task-derived.cjs)
  const stale = derived.handoffStale(task) ? { handoff_stale: true } : {}; // ADR 0061 section 3
  return { ...task, holds_files: h.holds, holds_reason: h.reason, lease, ...lastLease, holder_pid_alive: holderPidAlive, last_checkpoint_id: ck ? ck.id : null, last_checkpoint_at: ck ? ck.written_at : null, integration, review, ...(conflict_fix ? { conflict_fix: true } : {}), ...(fix_past_default_cap ? { fix_default_cap, fix_past_default_cap } : {}), ...stale };
}

async function list(E, caller, args) {
  const states = Array.isArray(args.states) && args.states.length ? new Set(args.states) : null;
  if (args.leased_to !== undefined) return require('./task-leased-to.cjs').listLeasedTo(E, caller, args, states, { view, forRole }); // a worker's lease history (task-leased-to.cjs)
  const liveness = holds.runLiveness(E.store);
  const ctx = derived.context(E), tasks = ctx.all.filter(t => !states || states.has(t.state)).map(t => forRole(caller, view(E, t, liveness, ctx)));
  if (caller.role === 'worker') return { tasks };
  const made = PS.policyMadeIds(E.store); // one pass for the list, not a read per row
  const born = new Map(E.store.p('SELECT id, MIN(seq) AS m FROM task GROUP BY id').all().map((r) => [r.id, r.m])); // each task's first version: its creation order, which no later write moves
  const madeFor = PS.policyMadeFor(E.store); // what the step that made the task acted on (never cleared by a later write)
  return { tasks: tasks.map(t => ({ ...t, created_seq: born.get(t.id), policy_made: made.has(t.id), ...(madeFor.has(t.id) ? { made_for: madeFor.get(t.id) } : {}) })) };
}

async function get(E, caller, args) {
  if (!args.task_id) throw err('E_ARGS', 'task.get needs a task_id');
  const t = rows.current(E.store, 'task', args.task_id);
  if (!t) throw err('E_NOT_FOUND', `no task row exists for ${args.task_id}`, { task_id: args.task_id });
  const v = forRole(caller, view(E, t));
  return caller.role === 'worker' ? v : { ...v, policy_made: PS.byPolicy(E.store, 'task', t.id) }; // a worker sees no policy (ADR 0071)
}

async function evaluate(E, caller, args, queued = null) {
  if (!args.task_id) throw err('E_ARGS', 'task.evaluate needs a task_id');
  if (args.worktree !== undefined && (!args.worktree || typeof args.worktree !== 'string')) throw err('E_ARGS', 'task.evaluate needs the worktree the acceptance criteria run in');
  if (args.base !== undefined && (typeof args.base !== 'string' || !args.base)) throw err('E_ARGS', 'task.evaluate: base must be a non-empty string (a commit or ref)');
  if (args.trigger !== undefined && args.trigger !== 'release') throw err('E_ARGS', 'task.evaluate: trigger is release (the run manager evaluating a hand-back) or absent');
  const task = rows.current(E.store, 'task', args.task_id);
  if (!task) throw err('E_NOT_FOUND', `no task row exists for ${args.task_id}`, { task_id: args.task_id });
  const leaseAtStart = (rows.currentLeaseForTask(E.store, task.id) || {}).id || null; // read with the task, before any await
  const handAt = (t) => (t.handoff && Number(t.handoff.at)) || null, handAtStart = handAt(task); // a release keeps the lease id, so the hand-back is compared by its own time
  // The same two gates assign applies, checked before any command runs and again inside the write's transaction. `done` is
  // final: a re-run would overwrite its passing evidence, or keep `done` over failing results. An open dependency is refused
  // rather than evaluated without `done`, because a task is not done while its dependency is open (ADR 0013 section 1).
  const gate = (t) => {
    require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, t); // a live run's task is that run's
    if (t.state === 'done') throw err('E_TASK_DONE', `task ${t.id} is already done${t.results && t.results.evaluated_at ? ` (evaluated at ${t.results.evaluated_at})` : ''}; its results are in task_list with task_ids. To redo the work, create a new task`, { task_id: t.id, state: 'done' });
    if (t.state === 'cancelled') throw err('E_ARGS', `task ${t.id} was cancelled, which is final; there is nothing to evaluate`, { task_id: t.id, state: 'cancelled' });
    assertDependenciesDone(E, t);
  };
  E.store.tx(() => gate(rows.current(E.store, 'task', args.task_id) || task));

  // Lazy: verdict.cjs is loaded only when a write path needs it, never when a core is opened to read.
  const { verdictCheck } = require('./verdict.cjs');
  const at = require('./methods-worktree.cjs').evaluateTarget(task, args); // ADR 0053 decision 4: the recorded worktree and base
  const EC = args.cancel_key !== undefined ? require('./evaluate-cancel.cjs') : null; // ADR 0058: a release evaluation can be cancelled
  const cancel = EC ? EC.register(args.cancel_key) : null;
  const envT0 = Date.now();
  const env = await require('./check-env.cjs').forTask(E.store, task, at.worktree); // ADR 0080: the environment the commands run in, recorded; nothing reads it to decide
  const J = require('./judged.cjs'), judged = await J.stateOf(task, at.worktree); // ADR 0060 decisions 4 and 6: what integrate may merge
  const IE = await require('./integration-exclude.cjs').resolve(E, task, at.worktree); // the heads belay recorded for the run's integration branch (never the live ref alone)
  let commandChecks;
  try { commandChecks = await require('./activity.cjs').within({ dir: E.dataDir, task_ids: [task.id] }, async () => runAcceptance(await require('./evaluate-run-checks.cjs').acceptanceFor(E, task, at.worktree), at.worktree, task.files_owned, { ...at, integration: IE, cancel, budgetMs: Math.max(1, require('./evaluate-cancel.cjs').budgetAfter(queued && queued.waited_ms, ACCEPTANCE_BUDGET_MS, args.trigger) - (Date.now() - envT0)), beside: (a, b) => require('./evaluate-cancel.cjs').during(task.id, a, b) })); } finally { if (cancel) EC.unregister(args.cancel_key, cancel); }
  if (cancel && cancel.cancelled) throw EC.cancelled(task, cancel);
  // The commit messages the task added: a Co-Authored-By or "Generated with" line fails the evaluation unless the run allows them. A pass is
  // a fact on the results, never a check, so it cannot make a task with no criteria done; a failure opens it. Not judged: a review (its range
  // is the judged work's tree) and a tree with no recorded or given base (the default base would blame a feature branch's own history).
  let cmCheck = null, cmFact = null, cmConvention = null; // cmConvention: commit-convention.cjs, a fact on the results and never a check
  const runRow = rows.current(E.store, 'run', task.run_id);
  if (at.base && !(task.acceptance && task.acceptance.verdict === true)) {
    const cm = await require('./commit-messages.cjs').check(at.worktree, await require('./evaluate.cjs').resolveRefs(at.worktree, at.base), IE.exclude, { attribution: !(runRow && runRow.allow_commit_attribution), belayHeads: require('./commit-convention.cjs').belayHeads(E.store, task) });
    if (cm && cm.check) cmCheck = cm.check; else if (cm && cm.fact) cmFact = cm.fact;
    if (cm && cm.convention) cmConvention = cm.convention;
  }
  // The commands can run for minutes, so the row is read again inside the transaction that writes it: a
  // release that landed meanwhile (its handoff, its state) is what the verdict check reads and what the
  // written row carries forward (ADR 0025 decision 4).
  const row = E.store.tx(() => {
    E.assertRunOpen(caller, 'task.evaluate'); // run.end may have committed while the commands ran (audit D42)
    const fresh = rows.current(E.store, 'task', args.task_id) || task;
    gate(fresh);
    if ((fresh.amended || []).length !== (task.amended || []).length) throw err('E_BUSY', `task ${task.id}'s acceptance was amended while it was evaluated; nothing was written. Evaluate it again`, { op: 'evaluate', task_id: task.id, amended: true }); // ADR 0061
    // Assigned again while the commands ran: the evidence is of the earlier hand-back's tree, and `done` would un-earn the new lease.
    if (((rows.currentLeaseForTask(E.store, task.id) || {}).id || null) !== leaseAtStart) throw err('E_BUSY', `task ${task.id} was assigned again while it was evaluated; nothing was written. Evaluate it again after the new hand-back`, { op: 'evaluate', task_id: task.id, reassigned: true });
    // Handed back while the commands ran: the evidence is of the tree before the hand-back, and `done` would drop the handed-back commit from what merges.
    if (handAt(fresh) !== handAtStart) throw err('E_BUSY', `task ${task.id} was handed back while it was evaluated, so the evidence is of the tree before the hand-back; nothing was written. Evaluate it again`, { op: 'evaluate', task_id: task.id, handoff_moved: true });
    const checks = [...commandChecks, ...(cmCheck ? [cmCheck] : [])];
    if (fresh.acceptance && fresh.acceptance.verdict === true) checks.push(verdictCheck(E.store, fresh));
    if (fresh.acceptance && fresh.acceptance.handoff) checks.push(require('./handoff-check.cjs').handoffCheck(E.store, fresh)); // ADR 0058 decision 6
    // Nothing checked is not the same as everything passed. A task with no acceptance criteria has no
    // executable evidence, so it can never reach `done` through this call.
    // A run-level check that did not finish in the evaluation's budget (not_finished) is not the builder's failure: the merge runs it with its own budget, and the result lists it.
    const counted = checks.filter(c => !c.not_finished), unfinished = checks.filter(c => c.not_finished);
    const executable = counted.length > 0 && counted.every(c => c.executable);
    const passed = counted.length > 0 && counted.every(c => c.passed);
    const results = {
      evaluated_at: Date.now(), executable, passed, checks, ...(unfinished.length ? { run_level_unfinished: unfinished.map(c => ({ argv: c.argv })) } : {}), ...(cmFact ? { commit_messages: cmFact } : {}), ...(cmConvention ? { commit_convention: cmConvention } : {}),...(args.trigger ? { trigger: args.trigger } : {}), ...(queued ? { queued } : {}), ...J.fields(judged), ...(IE.anomaly ? { integration_anomaly: IE.anomaly, warning: [J.fields(judged).warning, IE.anomaly.message].filter(Boolean).join('; ') } : {}), ...(env ? { env } : {}), ...(checks.some(c => c.flaky) ? { flaky: true } : {}), // ADR 0060: what was judged (4, 6); a pass only on a retry is never silent (2)
      ...(checks.length === 0 ? { note: 'the task declares no acceptance criteria, so nothing was executed and nothing is proven' } : {}),
    };
    require('./check-flake.cjs').record(E.store, checks, judged); // 0.4.0: the store-wide flaky-check record, in this write
    return rows.append(E.store, 'task', {
      ...fresh, results: require('./follow-up-request.cjs').carry(fresh, results), state: executable && passed ? 'done' : fresh.state,
    }, E.writtenBy(caller), Date.now());
  });
  E.noteWrite();
  return row;
}

// ---- leases ---------------------------------------------------------------
function requireLease(E, leaseId) {
  if (!leaseId) throw err('E_ARGS', 'this call needs a lease_id');
  const l = rows.current(E.store, 'lease', leaseId);
  if (!l) throw err('E_NOT_FOUND', `no lease row exists for ${leaseId}`, { lease_id: leaseId });
  return l;
}

// A lease id alone is not authority. The current lease of a task is the highest-seq lease row for that
// task (api.md §2), so appending a row for a lease the orchestrator already superseded would make the
// old lease current again and hand the task back to its previous holder. Renewing or releasing a
// superseded lease is therefore refused: a worker may act on its own lease, never outrank an
// assignment (ADR 0010 §4).
function requireCurrentLease(E, leaseId) {
  const l = requireLease(E, leaseId);
  const current = rows.currentLeaseForTask(E.store, l.task_id);
  if (!current || current.id !== l.id) {
    throw err('E_LEASE_EXPIRED', `lease ${l.id} on task ${l.task_id} was superseded by lease ${current ? current.id : 'none'}, so it is no longer that task's lease`,
      { lease_id: l.id, task_id: l.task_id, superseded_by: current ? current.id : null, current_holder: current ? current.holder : null });
  }
  return l;
}

// A lease that ran out is still its holder's while it is the task's current, unreleased lease and the task is `assigned`: a release is accepted
// on it (releaseNow) and so is a renew, or a host that slept past the lease's length would lose every lease. One transaction, so no second live lease.
async function renew(E, caller, args) {
  const row = E.store.tx(() => {
    const l = requireCurrentLease(E, args.lease_id);
    if (l.holder !== caller.worker_id || l.holder_role !== 'worker' || require('./worker-run-guard.cjs').leaseOfOtherRun(E, caller, l)) {
      throw err('E_NOT_HOLDER', `lease ${l.id} is held by ${l.holder_role} ${l.holder} under run ${l.run_id}, and this call came from worker ${caller.worker_id} of run ${caller.run_id}`, { lease_id: l.id, holder: l.holder, holder_role: l.holder_role, lease_run_id: l.run_id });
    }
    const t = Date.now();
    if (l.released_at != null) throw err('E_LEASE_EXPIRED', `lease ${l.id} was released at ${l.released_at} and a released lease cannot be renewed`, { lease_id: l.id, released_at: l.released_at });
    if (l.expires_at != null && Number(l.expires_at) < t) {
      const task = rows.current(E.store, 'task', l.task_id);
      if (!require('./lease-held.cjs').currentlyHeld(l, task)) throw err('E_LEASE_EXPIRED', `lease ${l.id} expired at ${l.expires_at}, ${t - Number(l.expires_at)} ms ago, and task ${l.task_id} is ${task ? task.state : 'gone'}, so the orchestrator must assign it again`, { lease_id: l.id, expires_at: l.expires_at, task_state: task ? task.state : null });
    }
    return rows.append(E.store, 'lease', { ...l, expires_at: t + ttlFrom(args), ttl_ms: ttlFrom(args) }, E.writtenBy(caller), t);
  });
  E.noteWrite();
  return row;
}

// ADR 0025 decision 1: every check happens before anything is written.
function checkResult(caller, result) {
  if (caller.role !== 'worker') throw err('E_ARGS', 'lease.release: an operator release hands nothing back; only the worker holding the lease may pass a result');
  if (result === null || typeof result !== 'object' || Array.isArray(result)) throw err('E_ARGS', 'lease.release: result must be a plain JSON object');
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (bytes > HANDOFF_MAX_BYTES) throw err('E_ARGS', `lease.release: result is ${bytes} bytes serialized and the limit is ${HANDOFF_MAX_BYTES}`, { bytes, limit: HANDOFF_MAX_BYTES });
}

// ADR 0040 decision 6: a worker cites memory as `result.memory_ids`. Each id is looked up in the store; the ones
// with no row are recorded beside the hand-back as `memory_ids_missing`. A citation is a claim, so a missing
// id never refuses the release. Returns null when the result cites nothing, and the field is then not written.
function missingCitations(E, result) {
  if (!Object.prototype.hasOwnProperty.call(result, 'memory_ids')) return null;
  const ids = result.memory_ids;
  if (!Array.isArray(ids)) return [ids];
  const find = E.store.p('SELECT 1 FROM memory_entries WHERE id = ?');
  const missing = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || !find.get(id)) { if (!missing.some((m) => m === id)) missing.push(id); }
  }
  return missing;
}

async function release(E, caller, args) {
  return require('./methods-memory-notes.cjs').serialised(E, caller, args, () => releaseNow(E, caller, args));
}

async function releaseNow(E, caller, args) {
  if (args.result !== undefined) checkResult(caller, args.result);
  // ADR 0047: with the run's notes lever on, the hand-back's notes and marks are checked and embedded here, before
  // anything is written; with it off this is null and the release below is exactly what it was.
  const NM = require('./methods-memory-notes.cjs');
  const got = await NM.prepare(E, caller, args);
  // ADR 0034 amendment 1: under `off` the hand-back's notes are dropped and the lease still releases; the result says so.
  const dropped = got && got.dropped ? { notes_dropped: got.dropped } : null;
  const prep = dropped ? null : got;
  const RT = require('./review-tree.cjs'), treeNow = await RT.releaseSnapshot(E, args), foreignNow = await require('./work-lease-tree.cjs').releaseSnapshot(E, args); // ADR 0054 amendment 1: a review's tree at the hand-back; a work lease's other trees
  const out = E.store.tx(() => {
    E.assertRunOpen(caller, 'lease.release'); // the notes were embedded above; run.end may have committed meanwhile (audit D42)
    // Releasing a superseded lease would destroy the current holder's live lease, so the currency rule
    // applies to the operator too; what the operator overrides is the holder check, not the rule that a
    // release acts on the lease the task actually has.
    LHD.refuseSupersededDeath(E.store, args.lease_id); // ADR 0026 amendment 2: a death release the task has moved on from is named
    const l = requireCurrentLease(E, args.lease_id);
    if (caller.role === 'worker' && (l.holder !== caller.worker_id || l.holder_role !== 'worker' || require('./worker-run-guard.cjs').leaseOfOtherRun(E, caller, l))) {
      throw err('E_NOT_HOLDER', `lease ${l.id} is held by ${l.holder_role} ${l.holder} under run ${l.run_id}, and this call came from worker ${caller.worker_id} of run ${caller.run_id}`, { lease_id: l.id, holder: l.holder, holder_role: l.holder_role, lease_run_id: l.run_id });
    }
    const task = rows.current(E.store, 'task', l.task_id);
    if (!task) throw err('E_NOT_FOUND', `lease ${l.id} names task ${l.task_id}, which has no row in this store`, { lease_id: l.id, task_id: l.task_id });
    // ADR 0025 amendment 1: a release never un-earns `done`, and cannot replace the verdict it rests on.
    if (task.state === 'done' && args.result !== undefined) throw err('E_ARGS', `lease.release: task ${task.id} is done and its hand-back stands: it cannot be replaced, and a done task cannot be assigned again${prep && prep.lv && prep.lv.notes_reflection ? '; to add your notes, call lease_release again with the notes and no result' : ''}`, { task_id: task.id });
    const t = Date.now(), by = E.writtenBy(caller), late = LHD.isLateHandback(caller, l, task); // late: the holder's death released it first
    const stood = caller.role === 'worker' && task.state !== 'done' && (l.released_at == null || late) ? require('./handoff-check.cjs').requireFields(task, args) : null; // the task's own declared fields, before anything is written; a stand-down's reason
    if (dropped && l.released_at != null && !late) {
      // A second call on a released lease carries only notes, and they are dropped: nothing is written.
      return { ...task, last_checkpoint_id: (rows.lastCheckpoint(E.store, l.task_id) || {}).id || null, released_reason: args.reason || null, ...dropped };
    }
    if (prep && l.released_at != null && !late) {
      // A second call on a released lease only adds notes (the reflection turn): the release stands as it was written.
      if (args.result !== undefined) throw err('E_ARGS', `lease.release: lease ${l.id} was already released, so a second call may carry notes but not a new result. ${task.state === 'done' ? `Task ${task.id} is done and its hand-back stands; a done task cannot be assigned again` : 'The orchestrator can take a new hand-back by assigning this task to you again (task_assign)'}`, { lease_id: l.id });
      NM.claimAfterRelease(E, caller, prep, l, task.id); // only with memory.notes_reflection, once per lease
      return { ...task, last_checkpoint_id: (rows.lastCheckpoint(E.store, l.task_id) || {}).id || null, released_reason: args.reason || null, ...NM.commit(E, caller, prep, { task_id: task.id }) };
    }
    // Audit D44: with notes off nothing above handles a second call, and the release below would append another released
    // row and replace the hand-back it stands on. A released lease is released once; only the notes-only calls above return.
    if (l.released_at != null && !late) {
      throw err('E_ARGS', `lease.release: lease ${l.id} was already released at ${l.released_at}, so a second release would replace its hand-back; nothing was written. ${task.state === 'done' ? `Task ${task.id} is done and its hand-back stands; a done task cannot be assigned again` : 'The orchestrator can take a new hand-back by assigning this task to you again (task_assign)'}`, { lease_id: l.id, released_at: l.released_at });
    }
    if (!late) rows.append(E.store, 'lease', { ...l, released_at: t, ...(stood ? { released_reason: stood } : {}) }, by, t);
    let handoff = task.handoff;
    if (args.result !== undefined) {
      handoff = { result: args.result, by: caller.worker_id, lease_id: l.id, at: t };
      const missing = missingCitations(E, args.result);
      if (missing !== null) handoff.memory_ids_missing = missing;
      if ((l.tree && !l.tree.foreign) || RT.isReview(task)) Object.assign(handoff, RT.handBack(E.dataDir, caller.run_id, caller.worker_id, l.tree, treeNow && treeNow.worktree === l.tree.worktree ? treeNow : null)); // the tree's change and the scratch size
      Object.assign(handoff, require('./work-lease-tree.cjs').handBack(E.store, l, foreignNow, t));
    } else if (stood) handoff = { result: null, by: caller.worker_id, lease_id: l.id, at: t, stood_down: stood }; // replaces any earlier hand-back: this lease handed back nothing
    const row = rows.append(E.store, 'task', { ...task, state: task.state === 'done' ? 'done' : 'released', handoff }, by, t);
    const ck = rows.lastCheckpoint(E.store, l.task_id);
    return { ...row, last_checkpoint_id: ck ? ck.id : null, released_reason: args.reason || null, ...(prep ? NM.commit(E, caller, prep, { task_id: task.id }) : {}), ...(dropped || {}), ...(late ? LHD.lateReceipt(l) : {}) };
  });
  E.noteWrite();
  // A work or fix release (with or without a result) settles what reviewers left in the tree: did a commit take it (review-left.cjs). After the transaction, as git runs outside one.
  if (out && out.id && !(out.acceptance && out.acceptance.verdict === true)) await require('./review-left.cjs').settle(E, caller, out.id);
  return out;
}

async function takeControl(E, caller, args) {
  if (!args.task_id) throw err('E_ARGS', 'lease.takeControl needs a task_id');
  // Build step 6a-2, design item 1: the task row is read inside the same transaction as the writes it
  // authorises, exactly as assign() does, so the run_id the lease is stamped with is never stale by the
  // time it is written, and a lease belongs to its task's run, never the caller's.
  const out = E.store.tx(() => {
    const task = rows.current(E.store, 'task', args.task_id);
    if (!task) throw err('E_NOT_FOUND', `no task row exists for ${args.task_id}`, { task_id: args.task_id });
    // ADR 0046 decision 1: the operator's lease activates the task like an assignment does, so its files must be held by a
    // live run (the task's own: the operator has no run to re-home it to) and not yielded to one that is live now.
    // ADR 0059: belay does not know where the operator works, so the operator is judged as in the shared tree, and the
    // overlaps it lets through with tasks in their own worktrees are returned as `overlaps`.
    let overlaps = [];
    if (task.state !== 'done' && Array.isArray(task.files_owned) && task.files_owned.length) {
      if (holds.activationRun(E.store, task, null) == null) throw runNotLive(task, null);
      const scan = holds.scanOverlaps(E.store, task.files_owned, task.id, { run_id: task.run_id }, holds.treeOf(E.store, task, holds.OPERATOR)).filter((c) => !holds.idleDependentOf(E.store, c.task, task.id)); // a dependent nobody works yet waits for this task
      const first = scan.find((c) => c.same_tree);
      if (first) throw filesOverlap(first);
      overlaps = holds.acrossTrees(scan);
    }
    const old = rows.currentLeaseForTask(E.store, args.task_id);
    const t = Date.now(), by = E.writtenBy(caller);
    if (old && !old.released_at) rows.append(E.store, 'lease', { ...old, released_at: t }, by, t);
    const lease = rows.append(E.store, 'lease', {
      id: rows.newId(), task_id: args.task_id, run_id: task.run_id, holder: 'operator', holder_role: 'operator',
      granted_at: t, expires_at: t + ttlFrom(args), ttl_ms: ttlFrom(args), released_at: null, supersedes: old ? old.id : null,
    }, by, t);
    // `done` is the one state earned by executable evidence (api.md §2); take-control must not un-earn it.
    rows.append(E.store, 'task', { ...task, state: task.state === 'done' ? 'done' : 'assigned' }, by, t);
    return { old_lease: old, new_lease: lease, paused_worker: null, ...(overlaps.length ? { overlaps } : {}) };
  });
  E.noteWrite();
  return out;
}

// The lease a worker must hold before it may write a checkpoint (api.md §3, continuity.checkpoint).
function heldLease(E, taskId, workerId, runId) {
  const l = rows.currentLeaseForTask(E.store, taskId);
  if (!l || l.released_at != null) return null;
  if (l.holder !== workerId || l.holder_role !== 'worker') return null;
  if (runId && require('./worker-run-guard.cjs').liveOtherRun(E, runId, l.run_id)) return null; // the lease of another live run is that run's
  if (l.expires_at != null && Number(l.expires_at) < Date.now()) return null;
  return l;
}

// ADR 0058: a second evaluation of the same task and tree while one runs joins it (evaluate-cancel.cjs joinOrRun).
module.exports = { create, assign, assignTx, list, get, evaluate: (E, caller, args) => require('./evaluate-cancel.cjs').joinOrRun(E, args, (queued) => evaluate(E, caller, args, queued)), renew, release, takeControl, view, heldLease, overlaps: holds.overlaps, findCycle, dependsOf, refutedReview, TASK_STATES };
