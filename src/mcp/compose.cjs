'use strict';
// compose.cjs — orchestrator tools that are one core write followed by the step the prompt used to ask the orchestrator
// to remember (ADR 0058): the core call is the effect and its row is returned whole; the follow-up is a second effect,
// reported beside the row with what happened, and its failure never undoes or hides the first.
// `callCore(dotted, args)` is the adapter's own; `manager()` returns the run manager when this adapter has opened one.

// worker_spawn's default answer (ADR 0058 decision 9): what the orchestrator acts on. The rest (surface, plugins, instruction
// hashes, pid_created, argv_hash, token counters) is the receipt, behind view: "debug".
const HB = require('../run/handback.cjs'); // pure but for reading the Review standard
const SD = require('../run/stand-down.cjs'); // a worker that no longer holds a task is told, and a running turn is cut
const LM = require('../run/lease-move.cjs'); // a task's lease moves are made one at a time, and delivered only while the grant stands
const SPAWN_KEEP = ['id', 'substrate', 'pid', 'state', 'session_id', 'adapter_pid', 'worktree', 'task_id', 'started_at', 'ready_ms', 'model', 'permission_mode_effective', 'scratch', 'review'];
// `requested` is the spawn's own model argument. Codex reports no model on its stream (B5), so its row has none: the
// answer then names the model belay asked for, and says so in model_source.
function compactSpawn(row, requested = null) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const k of SPAWN_KEEP) if (row[k] !== undefined) out[k] = row[k];
  const asked = (row.agent && row.agent.model && row.agent.model.value) || requested || null;
  if (row.model != null) out.model_source = 'reported';
  else if (asked) { out.model = asked; out.model_source = 'requested'; }
  out.effort = row.agent && row.agent.effort ? row.agent.effort.value : (row.effort_requested ?? null);
  const builtins = row.surface && row.surface.builtins;
  out.tools = builtins != null ? builtins : (row.tools ?? null);
  if (row.permission_mode_degraded) out.permission_mode_degraded = row.permission_mode_degraded;
  return out;
}

const SD_WITHHOLD = ['failed', 'no_channel']; // the previous holder may still be writing: the new holder is not sent the task
const NO_CHECK = 'this task declares no acceptance check, so task_evaluate can never mark it done: give it commands, files_within_owned, verdict or handoff';
// ADR 0059 decision 3: an overlap with a task in another tree does not refuse, so the warning says where it will show.
const overlapWarning = (o) => Array.isArray(o) && o.length
  ? `these paths are also owned by ${o.map((x) => `task ${x.task_id} (${x.files.join(', ')})`).join(', ')} in another tree; a conflict at integrate happens only where the edits touch`
  : null;
const withWarnings = (out, ...w) => { const l = w.filter(Boolean); return out && l.length ? { ...out, warning: l.join('; ') } : out; };
const hasCheck = (a) => !!a && ((Array.isArray(a.commands) && a.commands.length > 0) || a.files_within_owned === true || a.verdict === true || !!a.handoff);

// A worker this adapter launched is the only one it has a channel to: an adopted row's process belongs to another adapter.
const launchedHere = (r, id) => !!(r && typeof r._worker === 'function' && r._worker(id));

// Lease grants whose task this process has sent to the worker (worker|lease), shared by every compose in the adapter: a repeat assignment of the same worker
// is not sent twice, and one whose delivery is not on record (a policy step's hand-over that failed) is sent.
const DELIVERED = new Set();

// `openManager()` opens the run manager when a tool needs one (spawn); `manager()` only reads whether it is open.
function createCompose({ callCore, manager, openManager, dataDir = null, runId = null, onPolicy = null }) {
  // ADR 0054 amendment 1: a review task's answer carries the reviewer's real scratch folder, made now if the worker has none (a
  // worker of another type given a review), so the orchestrator never names one of its own; the delivered task names it too.
  function withScratch(raw, workerId) {
    if (!raw || !raw.review || !dataDir || !workerId) return raw;
    const RS = require('../run/review-scratch.cjs');
    const scratch = require('../core/scratch-dir.cjs').scratchDir(dataDir, runId, workerId) || RS.ensure(dataDir, workerId, runId);
    return { ...raw, scratch: scratch || null };
  }

  // task_assign: assign, then send the worker its task: the resume line (which names the lease), `Task: <spec>` with the orchestrator's `prompt` added after it, and the hand-back rule. `deliver: false` assigns only.
  async function assign(args) {
    const { prompt = null, deliver = true, ...coreArgs } = args || {};
    return LM.serial(coreArgs.task_id, () => assignMove(coreArgs, prompt, deliver)); // the next move of this task starts when this one has delivered or withheld
  }

  async function assignMove(coreArgs, prompt, deliver) {
    // The worker is marked before the core commits the lease, so stop_idle_on_done sees an assign that commits during its own read (idle-stop.cjs).
    const here = manager();
    const endMark = require('../run/idle-stop.cjs').markAssign(launchedHere(here, coreArgs.worker_id) ? here._worker(coreArgs.worker_id) : null);
    let raw;
    try { raw = await callCore('task.assign', coreArgs); } finally { endMark(); }
    // The lease moved from a worker that was still holding it: that worker stands down BEFORE the new holder is sent the task, so the two never write in one tree.
    const old = raw && raw.existing !== true ? SD.supersededWorker(raw.old_lease, coreArgs.worker_id) : null;
    let prev = null;
    if (old) {
      const nw = manager();
      const sd = await standDownHolder(old, { task_id: coreArgs.task_id, kind: 'reassigned', to: coreArgs.worker_id, to_dir: launchedHere(nw, coreArgs.worker_id) ? nw._worker(coreArgs.worker_id).worktree : null });
      prev = { worker_id: old, sd, leftover: '' };
      if (launchedHere(nw, old) && typeof nw.dropLease === 'function') nw.dropLease({ worker_id: old, task_id: coreArgs.task_id });
      if (!SD_WITHHOLD.includes(sd.how) && !sd.shares_tree) { // read after the old holder has really stopped; a tree the old holder goes on writing in has no leftovers to list
        const r = manager();
        const u = await SD.uncommitted(raw && raw.task, launchedHere(r, old) && !require('../run/worker-dir.cjs').isHome(r._worker(old)) ? r._worker(old).worktree : null); // a home folder is no directory the task's work is in
        prev.leftover = u ? SD.leftoverLine(u.dir, u.paths) : '';
      }
    }
    const sent = await deliverTask(raw, coreArgs, prompt, deliver, prev);
    return prev ? { ...sent, previous_holder: prev.sd } : sent;
  }

  // Tell a worker that no longer holds a task (stand-down.cjs). The run manager does it for a worker this session launched; for another adapter's worker the
  // row says whether anything runs: a dead, stopped or parked one is no risk, anything else has no channel from here and the caller withholds the task.
  async function standDownHolder(workerId, args) {
    const r = manager();
    if (launchedHere(r, workerId) && typeof r.standDown === 'function') return r.standDown({ worker_id: workerId, ...args });
    return SD.byRow((id) => callCore('worker.get', { worker_id: id }), workerId, args.task_id);
  }

  // The task is leased to the worker: send it its task (assign, above, and fix_from_review with a worker_id, whose core call wrote the lease with the fix).
  async function deliverTask(raw, coreArgs, prompt, deliver = true, prev = null) {
    const out = withWarnings(withScratch(raw, coreArgs.worker_id), raw && overlapWarning(raw.overlaps));
    const not = (reason, extra) => ({ ...out, delivered: { sent: false, reason, ...extra } });
    if (raw && raw.existing === true && raw.new_lease && raw.new_lease.holder && raw.new_lease.holder !== coreArgs.worker_id) return not(`the task is already held by ${raw.new_lease.holder}, not ${coreArgs.worker_id}, so nothing was sent to ${coreArgs.worker_id}`); // task.assign answers a standing lease of any worker as existing
    const sentKey = raw && raw.new_lease ? `${coreArgs.worker_id}|${raw.new_lease.id}` : null;
    if (raw && raw.existing === true && sentKey && DELIVERED.has(sentKey)) return not('the assignment already stands (existing) and the worker was told of it, so nothing was sent again'); // a policy step or an earlier call made it and told the worker (ADR 0072 decision 2); with no record of the delivery it is sent again
    if (prev && SD_WITHHOLD.includes(prev.sd.how)) return not(`the previous holder ${prev.worker_id} could not be stood down (${SD.why(prev.sd)}), so the task was not sent to ${coreArgs.worker_id}: ${prev.worker_id} may still be writing in the tree. ${SD.remedy(prev.worker_id, coreArgs.worker_id, coreArgs.task_id)}`);
    const r = manager();
    if (launchedHere(r, coreArgs.worker_id) && raw && raw.new_lease && raw.new_lease.id) { // nothing is sent, and the worker's record is not moved, on an old answer: the grant this call made must still be the task's lease (lease-move.cjs)
      const g = await LM.stillGranted(() => callCore('task.get', { task_id: coreArgs.task_id }), raw.new_lease.id);
      if (!g.ok) return not(`nothing was sent to ${coreArgs.worker_id}: ${g.reason}. If ${coreArgs.worker_id} should have ${coreArgs.task_id}, call task_assign again`);
    }
    const rule = HB.rule(out, await HB.facts((id) => callCore('task.get', { task_id: id }), out, () => callCore('run.get', {})), launchedHere(r, coreArgs.worker_id) ? (r._worker(coreArgs.worker_id) || {}).substrate : null); // the hand-back rule for this task, sent below and kept for the worker
    if (launchedHere(r, coreArgs.worker_id) && typeof r.retask === 'function') r.retask({ worker_id: coreArgs.worker_id, task_id: coreArgs.task_id, spec: out && out.task && out.task.spec, review: out && out.review, rule, lease_id: out && out.new_lease ? out.new_lease.id : null, task: out && out.task, scratch: out && out.scratch }); // the review's scratch folder is a Codex worker's writable root from its next turn; the worker's current task follows the assignment, delivered or not
    if (deliver === false) return not('deliver was false');
    if (!launchedHere(r, coreArgs.worker_id)) return not(`worker ${coreArgs.worker_id} was not launched by this session, so belay has no channel to it, and worker_message gives it no task (a Claude Code worker takes none, a Codex worker only while it rests); to move the task, call task_assign for ${coreArgs.task_id} to a worker this session launched: belay sends it at once unless ${coreArgs.worker_id} may still be running, and then that answer names the stop it needs`);
    const lease = out && out.new_lease ? out.new_lease.id : null;
    let head = `task ${coreArgs.task_id} lease=${lease}.`;
    try { const rl = await callCore('continuity.resumeLine', { task_id: coreArgs.task_id, first: true }); if (rl && rl.text) head = rl.text; } catch { /* the short head above still names the lease */ }
    const body = require('../run/task-body.cjs').body(out && out.task && out.task.spec, prompt) || 'Task: ';
    // The hand-back rule closes the message (a verdict task's is verdict-shaped and carries the Review standard); a reused reviewer's
    // note-review brief follows it, as at a spawn (handback.cjs, note-review.cjs).
    let tail = '';
    if (HB.isVerdict(out && out.task) && typeof r.reviewTail === 'function') { try { tail = (await r.reviewTail({ worker_id: coreArgs.worker_id, task_id: coreArgs.task_id })) || ''; } catch { tail = ''; } }
    const text = `${head}\n\n${prev && prev.leftover ? `${prev.leftover}\n\n` : ''}${prev && prev.sd.shares_tree ? `${SD.sharedLine(prev.worker_id, prev.sd.shares_tree)}\n\n` : ''}${body}${out && out.scratch ? require('../run/review-scratch.cjs').firstLine(out.scratch) : ''}${out && out.review ? require('../run/review-scratch.cjs').treeLine(out.review) : ''}${rule}${require('../run/tree-line.cjs').treeLine(out && out.task, (r._worker(coreArgs.worker_id) || {}).substrate, require('../run/coder-tree.cjs').goesToTree(r._worker(coreArgs.worker_id)))}${require('../run/coder-tree.cjs').differsLine(r._worker(coreArgs.worker_id), out && out.task)}${tail}`; // the last line: a live worker keeps the instructions of the tree it started in, so it is told when this one's are others
    try {
      const m = await r.message({ worker_id: coreArgs.worker_id, text });
      if (sentKey) DELIVERED.add(sentKey);
      return { ...out, delivered: { ...m, sent: true } };
    } catch (e) {
      return not(`the task is assigned but the message was not sent: ${e && e.message}; once ${coreArgs.worker_id} can take a message, call task_assign for ${coreArgs.task_id} to ${coreArgs.worker_id} again, which sends it`, { error: (e && e.code) || 'E_INTERNAL' });
    }
  }

  // `belay task assign`: the operator's CLI has written the lease and stood the old holder down, and asks for the task to be sent as task_assign sends it. `new_lease` and
  // `review` are the core's answer to that assign, `previous_holder` the stand-down's. The task is read from the store, and nothing is sent unless `new_lease` is still its lease.
  async function deliverAssigned({ task_id, worker_id, new_lease, review = null, previous_holder: old = null }) {
    return LM.serial(task_id, async () => {
      const g = await LM.stillGranted(() => callCore('task.get', { task_id }), new_lease && new_lease.id);
      if (!g.ok) return { task_id, delivered: { sent: false, reason: g.reason } };
      const task = await callCore('task.get', { task_id });
      const r = manager();
      if (old && launchedHere(r, old.worker_id) && typeof r.dropLease === 'function') r.dropLease({ worker_id: old.worker_id, task_id });
      const u = old && old.shares_tree ? null : await SD.uncommitted(task, null); // what an earlier holder, the operator included, left in the task's tree
      const prev = { worker_id: old ? old.worker_id : null, sd: old || {}, leftover: u ? SD.leftoverLine(u.dir, u.paths) : '' };
      const sent = await deliverTask({ task, new_lease, ...(review ? { review } : {}) }, { task_id, worker_id }, null, true, prev);
      return { task_id, delivered: sent.delivered };
    });
  }

  // fix_from_review: the core writes the fix, and with `worker_id` its lease to that worker in the same transaction, under task_assign's own checks (task.fixFromReview), so the plan's fix step can never
  // see the fix open and unleased and stands down. Here the worker is told: the message is the only step left, and when it fails the lease stands and the answer says so. Without a worker_id the plan's fix step assigns the fix while that step can still be taken; once it ended, or in a plan with none, the fix stays open until a task_assign.
  async function fixFromReview(args) {
    const workerId = args && args.worker_id;
    const here = workerId ? manager() : null;
    const endMark = require('../run/idle-stop.cjs').markAssign(workerId && launchedHere(here, workerId) ? here._worker(workerId) : null); // as task_assign: a lease committing during stop_idle_on_done's read
    let row;
    try { row = await callCore('task.fixFromReview', args); } finally { endMark(); }
    if (!workerId || !row || !row.assigned || !row.assigned.new_lease) return row;
    const { assigned, ...fix } = row;
    const sent = await deliverTask({ task: fix, new_lease: assigned.new_lease }, { task_id: fix.id, worker_id: workerId }, null, true);
    return { ...fix, assigned: { worker_id: workerId, lease: assigned.new_lease.id, delivered: sent && sent.delivered ? sent.delivered : null, ...(sent && sent.delivered && sent.delivered.sent === false ? { note: 'the fix is leased to the worker but the task was not sent to it; the lease stands: delivered.reason says why; task_assign the fix again, to the same worker once it can take a message, else to a worker this session launched' } : {}) } };
  }


  // task_evaluate: a Codex worker's hand-back is committed first (handback-commit.cjs), then the evaluation, then (with the stop_idle_on_done lever)
  // the stop of the worker whose hand-back made it done.
  async function evaluate(args) {
    const r = manager();
    const task = { get: async (a) => callCore('task.get', a), recordCommit: (a) => callCore('task.recordCommit', a) };
    const cur = args && args.task_id ? await task.get({ task_id: args.task_id }).catch(() => null) : null; // a task that cannot be read: the evaluation itself says why
    await require('../run/handback-commit.cjs').beforeEvaluate({ task }, cur, async (id) => { // a holder with no worker row (the orchestrator, the operator) commits for itself
      if (launchedHere(r, id)) return { live: r._worker(id) };
      try { return { row: await callCore('worker.get', { worker_id: id }) }; } catch { return {}; }
    });
    const row = await callCore('task.evaluate', args);
    if (!row || row.state !== 'done' || !r || typeof r.idleStop !== 'function') return row;
    const stop = await r.idleStop(row);
    return stop ? { ...row, idle_stop: stop } : row;
  }

  async function spawn(args) {
    const { view = 'compact', assignCore: _never, ...rest } = args || {}; // assignCore is the policy executor's own argument, never a tool's
    const m = await openManager();
    const row = await m.spawn(rest);
    const w = (row && typeof m._worker === 'function' && m._worker(row.id)) || {};
    const said = { ...(w.previousHolder ? { previous_holder: w.previousHolder } : {}), ...(w.runPaused ? { run_paused: w.runPaused } : {}) }; // the worker the task was taken from (stand-down.cjs); the run is paused (spawn-move.cjs)
    if (view === 'debug') return Object.keys(said).length ? { ...row, ...said } : row;
    const out = { ...compactSpawn(row, rest.model), ...said };
    const lease = row && row.task_id ? await leaseNote(row.task_id, row.id) : null;
    return lease ? { ...out, lease } : out;
  }

  // The lease spawn made for a task: its id and `expires_at`, and how it is kept (ADR 0026). The worker's own adapter renews it
  // each minute once under half its length remains, while the worker's row is running, its pid answers and its last event is
  // younger than the lease is long; a worker that is parked, paused, stopped, dead or silent that long is not renewed. A read
  // that fails leaves the answer without the field.
  async function leaseNote(taskId, workerId) {
    try {
      const l = ((await callCore('task.get', { task_id: taskId })) || {}).lease;
      if (!l || l.holder !== workerId) return null;
      return { id: l.id, expires_at: l.expires_at, ttl_ms: l.ttl_ms, renewal: 'belay renews it while the worker runs and is active within ttl_ms; a paused, stopped, dead or silent worker is not renewed' };
    } catch { return null; }
  }

  // worker_last_reply (B11): read from the worker's recorded stream (last-reply.cjs); no core call, no write.
  const lastReply = async (args) => require('./last-reply.cjs').read(dataDir, args.worker_id);

  // task_create (B4): the row as written, with a warning when it declares no check, since such a task can never be done, and
  // (ADR 0059) when it owns paths a task in another tree owns too.
  // task_create { preview: true }: the core runs the create's checks and writes nothing (task-preview.cjs). Here the merge_checks shape is checked and
  // echoed as what WOULD be set, and each named worker is given the context size `status` shows for it (status-context.cjs).
  async function preview(args) {
    const { merge_checks, preview: _p, ...rest } = args;
    if (merge_checks !== undefined) require('../core/integration-checks.cjs').checkShape(merge_checks, 'task_create', 'merge_checks');
    const would = merge_checks !== undefined ? { merge_checks: { would_set: merge_checks } } : {};
    if (merge_checks !== undefined && rest.spec === undefined && rest.tasks === undefined && rest.amend !== true) { // with no task the real call only sets the checks
      const state = ((await callCore('run.get', {})) || {}).run;
      if (!state || state.ended_at != null) return { preview: true, refused: { code: 'E_ARGS', message: `task_create: merge_checks cannot be set, the run ${state ? 'has ended' : 'has no row'}`, detail: { field: 'merge_checks' } } };
      return { preview: true, tasks: [], ...would };
    }
    const out = await callCore('task.create', { ...rest, preview: true });
    if (!out || out.refused) return out;
    const named = Array.isArray(out.named_workers) ? require('./status-context.cjs').add({ workers: out.named_workers }, dataDir, runId, { keepCursor: true }).workers : out.named_workers;
    const items = Array.isArray(rest.tasks) ? rest.tasks : [rest]; // the warnings a real call gives, per task, from what the call declared
    const tasks = out.tasks.map((t, i) => { const it = items[i] || {}; return t.existing === true ? t : withWarnings(t, !hasCheck(it.acceptance) && NO_CHECK, overlapWarning(t.overlaps)); });
    return { ...out, tasks, ...(named ? { named_workers: named } : {}), ...would };
  }

  async function create(args) {
    if (args && args.preview === true) return preview(args);
    // merge_checks (the run's, not the task's): validated first, set after the task is written, and answered from the row it wrote. With no spec it is the whole call.
    if (args && args.merge_checks !== undefined) {
      const { merge_checks, merge_checks_reason, ...rest } = args;
      const reason = merge_checks_reason === undefined ? {} : { reason: merge_checks_reason };
      require('../core/integration-checks.cjs').checkShape(merge_checks, 'task_create', 'merge_checks');
      if (rest.spec === undefined && rest.tasks === undefined && rest.amend !== true) return callCore('run.setMergeChecks', { merge_checks, ...reason });
      const state = ((await callCore('run.get', {})) || {}).run; // the run must be there and open before the task is written
      if (!state || state.ended_at != null) throw Object.assign(new Error(`task_create: merge_checks cannot be set, the run ${state ? 'has ended' : 'has no row'}; nothing was written`), { code: 'E_ARGS', detail: { field: 'merge_checks' } });
      await callCore('run.setMergeChecks', { merge_checks, ...reason, check_only: true }); // a refusal (a reason owed, a locked run) comes before the task is written
      const made = await create(rest);
      try { return { ...made, merge_checks: (await callCore('run.setMergeChecks', { merge_checks, ...reason })).merge_checks }; } catch (e) {
        const row = made && Array.isArray(made.tasks) ? made.tasks.map((t) => t.id).join(', ') : made && made.id; // the task is written; the error comes first, naming it
        throw Object.assign(new Error(`task_create: the task ${row} was written but merge_checks was not set (${e && e.message}); set it with task_create { merge_checks } and no spec`), { code: (e && e.code) || 'E_INTERNAL', detail: { written: row, field: 'merge_checks' } });
      }
    }
    const write = () => callCore('task.create', args);
    const out = args && args.amend === true && typeof args.id === 'string' && runId ? await require('./amend-halts.cjs').around({ call: callCore, runId }, args.id, args.policy !== undefined, write) : await write(); // an amend that leaves a halt standing on the work says which
    if (onPolicy && args && (args.policy != null || (Array.isArray(args.tasks) && args.tasks.some((t) => t && t.policy != null)))) onPolicy(); // a plan was written: the policy executor reads from now on
    const warn = (row) => withWarnings(row, row && !hasCheck(row.acceptance) && NO_CHECK, row && overlapWarning(row.overlaps));
    return out && Array.isArray(out.tasks) ? { ...out, tasks: out.tasks.map(warn) } : warn(out); // a batch keeps every top-level fact the core added (agents, ...), rebuilt from nothing // ADR 0062: a batch answers every row it wrote
  }

  // task_cancel: the cancel, then a short line to the worker whose lease it ended, when this session launched it.
  async function cancel(args) {
    return LM.serial(args && args.task_id, () => cancelMove(args));
  }

  async function cancelMove(args) {
    const out = await callCore('task.cancel', args);
    const l = out && out.released_lease;
    if (!l || l.holder_role !== 'worker') return { ...out, notified: null };
    const rr = manager(); if (launchedHere(rr, l.holder) && typeof rr.dropLease === 'function') rr.dropLease({ worker_id: l.holder, task_id: out.task.id });
    const sd = await standDownHolder(l.holder, { task_id: out.task.id, kind: 'cancelled', reason: args && args.reason, lease_id: l.id }); // the worker is told and a running turn is cut; one that does not answer is stopped
    const told = sd.how === 'interrupted' || sd.how === 'told';
    const notified = told ? { sent: true, how: sd.how }
      : { sent: false, how: sd.how, reason: sd.how === 'stopped' ? `the worker did not take the notice (${sd.because}), so it was stopped` : sd.how === 'paused' ? `worker ${l.holder} is paused, so it runs nothing; the pause stays as it is and its resume text names the task as cancelled` : sd.how === 'not_running' ? `worker ${l.holder} runs nothing (${sd.because})` : `the task is cancelled but worker ${l.holder} could not be stood down (${SD.why(sd)}): it may still be writing; stop it with belay worker kill ${l.holder} (by exact pid)`, ...(sd.error ? { error: sd.error.code } : {}) };
    return { ...out, notified, previous_holder: sd };
  }

  return { assign, deliverAssigned, evaluate, spawn, lastReply, create, cancel, fixFromReview };
}

// ADR 0058 decision 10: a row's `seq` is its version in the store, not an order a model should reason about, so every tool answer
// names it `rev`. Applied to the answer only; the store and the core keep `seq`. A row that already has `rev` keeps both as they are.
function revOf(v, depth = 0) {
  if (depth > 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => revOf(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k === 'seq' && !('rev' in v) ? 'rev' : k] = revOf(x, depth + 1);
  return out;
}

module.exports = { createCompose, compactSpawn, revOf, SPAWN_KEEP };
