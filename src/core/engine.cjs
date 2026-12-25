'use strict';
// engine.cjs — one dispatch for every Core method (api.md §3). The same `handle(method, params)` serves
// the pipe and in-process calls, so nothing is reachable over one path and not the other.
//
// Authority (ADR 0010 §4) is decided here and only here, from `params.caller`: the role decides which
// methods exist, and `caller.worker_id` decides which lease a worker may touch. A `caller` field inside
// a method's own arguments is not authority — the in-process facade strips it and substitutes the
// identity `openCore` was given from argv, and over the pipe the client sets it from its own argv.
// Nothing a model says reaches this decision.

const { err } = require('./errors.cjs');
const { ROLES } = require('./schema.cjs');
const { pidAlive, readOwnerLock, pipeName } = require('./lock.cjs');
const { isJobId } = require('./job-ids.cjs');
const memory = require('./methods-memory.cjs');
const run = require('./methods-run.cjs');
const task = require('./methods-task.cjs');
const taskHold = require('./methods-task-hold.cjs');
const continuity = require('./continuity.cjs');
const status = require('./status.cjs');
const permission = require('./methods-permission.cjs');
const search = require('./memory-search.cjs');
const memoryIndex = require('./memory-index.cjs');

// A method whose module is built apart: loaded on its first call, so this file does not need the module to
// load. A checkout without it refuses by name instead of throwing a bare require error.
function lazy(file, name) {
  return (E, caller, args) => {
    let mod;
    try { mod = require(file); }
    catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(file.slice(2))) {
        throw err('E_INTERNAL', `${name} is not available: ${file} is missing from this build`, { file, method: name });
      }
      throw e;
    }
    return mod[name](E, caller, args);
  };
}

const ALL = ROLES;
const ORCH = ['orchestrator'];
// `belay run` (build step 5a) attaches and ends the run as role operator: it is the process that
// spawns the orchestrator and is therefore the store owner and control server for the run's
// lifetime (ADR 0009). Build step 6a widened this to
// task.assign too, named below; every other orchestrator-only method is unaffected.
const ORCH_OR_OPERATOR = ['orchestrator', 'operator'];

// An operator on the harness channel may write a worker row only for a job of its own run (see 'worker.write').
function jobRowGuard(E, caller, args) {
  if (caller.role !== 'operator' || caller.channel !== 'harness' || !isJobId(args.id)) return false;
  if (args.run_id !== undefined && args.run_id !== null && args.run_id !== caller.run_id) return false;
  const prev = require('./rows.cjs').current(E.store, 'worker', args.id);
  return !prev || prev.run_id === caller.run_id;
}

const METHODS = {
  'memory.store': { roles: ALL, kind: 'write', fn: memory.store },
  // ADR 0040 §2: the read methods live in memory-search.cjs (layered, filtered, hybrid, with the honesty contract).
  'memory.get': { roles: ALL, kind: 'read', fn: search.get },
  'memory.search': { roles: ALL, kind: 'read', fn: search.search },
  'memory.list': { roles: ALL, kind: 'read', fn: search.list },
  'memory.timeline': { roles: ALL, kind: 'read', fn: search.timeline },
  'memory.get_many': { roles: ALL, kind: 'read', fn: search.getMany },
  // ADR 0042 §2: the bounded first-message index.
  'memory.index': { roles: ALL, kind: 'read', fn: memoryIndex.index },
  'memory.setStatus': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-status.cjs', 'setStatus') },
  // ADR 0047 decision 4: settles the pending notes a hand-back returned; the writer's own, or the orchestrator's or operator's.
  'memory.noteResolve': { roles: ALL, kind: 'write', fn: lazy('./methods-memory-notes.cjs', 'resolve') },
  // wave 4: a reviewer's per-note verdicts applied by belay after the citation check (harness channel only for the orchestrator role),
  // and the two reads the refuted-note wake and a review's brief are built from.
  'memory.noteVerdicts': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-note-review.cjs', 'noteVerdicts') },
  'memory.noteRefutation': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-note-review.cjs', 'noteRefutation') },
  'memory.noteBriefCapture': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-note-review.cjs', 'noteBriefCapture') },
  'memory.reviewBrief': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-note-review.cjs', 'reviewBrief') },
  // The notes lifecycle (scrub, review, archive). scrubApply and reviewApply are harness-channel calls (the check is inside);
  // noteRestore is the orchestrator's or the operator's; archivePurge is the operator's alone; the two reads are SELECTs.
  'memory.scrubApply': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-scrub.cjs', 'scrubApply') },
  'memory.reviewApply': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-review.cjs', 'reviewApply') },
  'memory.noteRestore': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-archive.cjs', 'noteRestore') },
  'memory.archivePurge': { roles: ['operator'], kind: 'write', fn: lazy('./methods-memory-archive.cjs', 'archivePurge') },
  'memory.scrubScope': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-stages.cjs', 'scrubScope') },
  'memory.reviewQueue': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-stages.cjs', 'reviewQueue') },
  // Promotion to an instruction file: nomination by code (harness channel); the operator's decision is `memory.notePromote { note_id, decision }`.
  'memory.notePromote': { roles: ['operator'], kind: 'write', fn: lazy('./methods-memory-promote-note.cjs', 'promoteNote') },
  'memory.nominate': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./memory-nominate.cjs', 'nominate') },
  'memory.promotedCheck': { roles: ['operator'], kind: 'read', fn: lazy('./methods-memory-promote-note.cjs', 'promotedCheck') },
  'memory.proposals': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-archive.cjs', 'proposals') },
  'memory.archivedDuplicates': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./methods-memory-archive.cjs', 'archivedDuplicates') },
  // ADR 0047 decision 1: run summaries found on demand; with the notes lever on they live in summary/<project>.
  'memory.summaries': { roles: ALL, kind: 'read', fn: lazy('./memory-summaries.cjs', 'summaries') },
  'memory.recordEvent': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-ledger.cjs', 'recordEvent') },
  'memory.events': { roles: ALL, kind: 'read', fn: lazy('./methods-ledger.cjs', 'events') },
  // The notes lifecycle's delivery, area and use facts (run's notes_sink lever): written at task end by the harness, read by note.
  'memory.recordChances': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./memory-chances.cjs', 'recordChances') },
  'memory.noteDeliveries': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./memory-chances.cjs', 'noteDeliveries') },
  'usage.record': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-ledger.cjs', 'usageRecord') },
  'usage.spend': { roles: ALL, kind: 'read', fn: lazy('./run-budget.cjs', 'usageSpend') },
  'usage.list': { roles: ALL, kind: 'read', fn: lazy('./methods-ledger.cjs', 'usageList') },
  'memory.delete': { roles: ALL, kind: 'write', fn: memory.delete },
  'memory.stats': { roles: ALL, kind: 'read', fn: memory.stats },
  // The notes stored without a vector, counted (and listed on request) by a plain read; status, notices and the panel show the count.
  'memory.unembedded': { roles: ALL, kind: 'read', fn: lazy('./notes-unembedded.cjs', 'unembedded') },
  // The in-flight claim of an archive review (the panel's button, the hand command): one review of a project at a time, by process identity.
  'memory.reviewClaim': { roles: ['operator'], kind: 'write', fn: lazy('./review-claim.cjs', 'reviewClaim') },
  'memory.reviewRelease': { roles: ['operator'], kind: 'write', fn: lazy('./review-claim.cjs', 'reviewRelease') },
  'memory.reviewState': { roles: ALL, kind: 'read', fn: lazy('./review-claim.cjs', 'reviewState') },
  // The notes held for the Opus archive reviewer (a hold of any kind), counted by a plain read; status, notices and the panel show the count.
  'memory.held': { roles: ALL, kind: 'read', fn: lazy('./notes-held.cjs', 'held') },
  // The operator's own settlement of a held note (`belay memory held settle`): archive, release (reports settled, note not verified) or re-offer. The explicit operator only.
  'memory.heldSettle': { roles: ['operator'], kind: 'write', fn: lazy('./methods-memory-held-settle.cjs', 'heldSettle') },
  // A held note the operator handed to the orchestrator (heldSettle, action orchestrator): what was handed over, the orchestrator's decision, and the operator's undo of it.
  'memory.heldHandedOver': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./held-hand-over.cjs', 'heldHandedOver') },
  'memory.heldDecide': { roles: ORCH, kind: 'write', fn: lazy('./held-hand-over.cjs', 'heldDecide') },
  'memory.heldUndo': { roles: ['operator'], kind: 'write', fn: lazy('./held-undo.cjs', 'heldUndo') },
  // A report that a note is wrong, by the operator (`belay memory report`) or the orchestrator (`memory_report`): marked on the note and held for the archive review in one transaction, as a worker's report is. Never a worker.
  'memory.noteReport': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-memory-note-report.cjs', 'noteReport') },
  // `belay memory embed --reembed`: which notes have a vector made from another template, and which of those can be rebuilt (a read).
  'memory.retemplate': { roles: ['operator'], kind: 'read', fn: lazy('./notes-unembedded.cjs', 'retemplate') },
  // The project's most used note subjects, for the hand-back question to offer a worker (a read; the run manager asks at spawn).
  'memory.noteSubjects': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./memory-subjects.cjs', 'noteSubjects') },
  // `belay memory embed`: one such note gets its vector and the near-duplicate check its hand-back skipped. The operator starts it; nothing else calls it.
  'memory.embedNote': { roles: ['operator'], kind: 'write', fn: lazy('./methods-memory-embed.cjs', 'embedNote') },
  // build 12b E2: start the embedder child and its load ahead of first use (the run's warm-up), so the
  // fork stall and the cold load happen before agents talk to the owner. kind 'write' so it reaches the owner.
  'memory.warm': { roles: ALL, kind: 'write', fn: memory.warm },
  // The first-message index's query vector, made by the owner's embedder (the path memory.search uses). kind 'write' only so the call
  // reaches the owner, as memory.warm does; it writes nothing. Harness channel only (the run manager).
  'memory.embedQuery': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-embed-query.cjs', 'embedQuery') },

  'status.get': { roles: ALL, kind: 'read', fn: status.get },

  'run.attach': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: run.attach },
  'run.end': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: run.end },
  // The start of `belay run` records the end of earlier runs whose processes are proven gone (run-end-lapsed.cjs). The run process only.
  'run.endLapsed': { roles: ['operator'], kind: 'write', fn: lazy('./run-end-lapsed.cjs', 'endLapsed') },
  // build step 6f, ADR 0023 amendment 3 decision 4.1: open to orchestrator and operator, same as
  // run.attach/run.end above — the run process itself writes it (role operator, belay run's own
  // identity), and it is read back through the ordinary run row.
  'run.setPaused': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: run.setPaused },
  'run.setEmbedderMode': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: run.setEmbedderMode },
  'run.setModelFallback': { roles: ['operator'], kind: 'write', fn: run.setModelFallback },
  'run.setBilling': { roles: ['operator'], kind: 'write', fn: lazy('./run-billing.cjs', 'setBilling') }, // the run's API-key billing facts (the user's opt-in, the orchestrator's reported source)
  'run.setBackgroundHold': { roles: ['operator'], kind: 'write', fn: lazy('./run-background-hold.cjs', 'setBackgroundHold') }, // the run process: only the orchestrator's background work holds the run open
  'run.assertNotPaused': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./paused-run.cjs', 'assertNotPaused') },
  'run.setBudget': { roles: ['operator'], kind: 'write', fn: lazy('./run-budget.cjs', 'setBudget') },
  'run.setMergeChecks': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./run-merge-checks.cjs', 'set') }, // the run's merge checks, replaced by the orchestrator or the launcher
  // The run's retrieval routing, resolved once (with the GPU probe) and recorded on its row; the run process calls it after run.attach.
  'run.pinRouting': { roles: ['operator'], kind: 'write', fn: lazy('./retrieval-pin.cjs', 'pinRouting') },
  // `belay memory embed --model <gguf id>` and the run start's wait: one bounded drain of a heavy embedder's backlog.
  'memory.drainHeavy': { roles: ['operator'], kind: 'write', fn: lazy('./heavy-drain.cjs', 'drainMethod') },
  'run.get': { roles: ALL, kind: 'read', fn: run.getRun },
  // build step 4a: every run's current row, so a CLI with no run id argument (belay status) has a way to find the current run at all.
  'run.list': { roles: ALL, kind: 'read', fn: run.listRuns },
  // 0.4.0 (item J): the check commands whose outcome flipped on one tree; check-flake.record writes the rows inside task.evaluate's write.
  'check.flake': { roles: ALL, kind: 'read', fn: lazy('./check-flake.cjs', 'list') },

  // `harnessGuard(E, caller, args)`: the one write an operator on the harness channel (core.harness(), never a tool call) may make
  // beyond its roles. The run process becomes the parent of the run-close stages' child and writes that child's rows, and only
  // those: a reserved job id (scrub-, archreview-, notereview-) whose row, if one exists, belongs to the caller's own run.
  'worker.write': { roles: ORCH, harnessGuard: jobRowGuard, kind: 'write', fn: run.writeWorker },
  'worker.get': { roles: ALL, kind: 'read', fn: run.getWorker },
  'worker.list': { roles: ALL, kind: 'read', fn: run.listWorkers },
  // build step 6b, ADR 0019 decision 6: operator only, the CLI's `worker rm` (mode W); no MCP tool.
  'worker.forget': { roles: ['operator'], kind: 'write', fn: run.forgetWorker },

  'task.create': { roles: ORCH, kind: 'write', fn: task.create },
  // build step 6a, ADR 0010 §4 amendment 1: opened to the operator as well (see the comment above
  // ORCH_OR_OPERATOR); the MCP adapter's task_assign tool stays orchestrator-only.
  'task.assign': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: require('./paused-run.cjs').gate(task.assign) },
  // The run manager asks this before it relaunches a worker (restart, resume, a Codex turn): the task it holds is held for the manager's live run, or the relaunch is refused.
  'task.ensureHold': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: taskHold.ensureHold },
  // The run manager records that belay committed a Codex worker's hand-back (Codex's sandbox cannot commit), or why it could not.
  'task.recordCommit': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: require('./methods-task-commit.cjs').recordCommit },
  'task.list': { roles: ALL, kind: 'read', fn: task.list },
  'task.get': { roles: ALL, kind: 'read', fn: task.get },
  'task.evaluate': { roles: ORCH, kind: 'write', fn: task.evaluate },
  // ADR 0058 decision 3: the fix task a refuted review calls for, its repairs and depends_on inferred; written by task.create.
  'task.fixFromReview': { roles: ORCH, kind: 'write', fn: lazy('./methods-task-fix.cjs', 'fixFromReview') },
  // ADR 0058 decision 7: give up on a task; its lease is released and its files are no longer held.
  'task.cancel': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-task-cancel.cjs', 'cancel') },
  // ADR 0058: cancel a release evaluation in flight in the owner, by its key; a write so that it runs where the commands run.
  'task.evaluateCancel': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./evaluate-cancel.cjs', 'evaluateCancel') },
  // ADR 0053: a worktree and branch per task, made and removed by belay, and the explicit merge-and-evaluate step.
  'task.worktreeCreate': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-worktree.cjs', 'worktreeCreate') },
  'task.worktreeRemove': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-worktree.cjs', 'worktreeRemove') },
  // ADR 0065: the run's close removes the task trees it can prove finished; the operator's only, with no MCP tool.
  'task.worktreeSweep': { roles: ['operator'], kind: 'write', fn: lazy('./methods-worktree-sweep.cjs', 'sweep') },
  'task.worktreeSweepCancel': { roles: ['operator'], kind: 'write', fn: lazy('./methods-worktree-sweep.cjs', 'cancel') },
  // ADR 0065 amendment 3: the same removal for the trees of runs that lapsed; without yes, the preview.
  'task.worktreePrune': { roles: ['operator'], kind: 'write', fn: lazy('./methods-worktree-prune.cjs', 'prune') },
  'integration.merge': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./methods-integration.cjs', 'merge') },
  'integration.remove': { roles: ['operator'], kind: 'write', fn: lazy('./methods-integration.cjs', 'remove') },
  'integration.list': { roles: ALL, kind: 'read', fn: lazy('./methods-integration.cjs', 'list') },
  'integration.get': { roles: ALL, kind: 'read', fn: lazy('./methods-integration.cjs', 'get') },

  'lease.renew': { roles: ['worker'], kind: 'write', fn: task.renew },
  'lease.release': { roles: ['worker', 'operator'], kind: 'write', fn: task.release },
  'lease.takeControl': { roles: ['operator'], kind: 'write', fn: task.takeControl },

  'continuity.checkpoint': { roles: ['worker', 'orchestrator'], kind: 'write', fn: continuity.checkpoint },
  'continuity.lastCheckpoint': { roles: ALL, kind: 'read', fn: continuity.lastCheckpoint },
  'continuity.resumeLine': { roles: ALL, kind: 'read', fn: continuity.resumeLine },
  'continuity.resumeDoc': { roles: ALL, kind: 'read', fn: continuity.resumeDoc },

  // build step 6d, ADR 0020 decision 2: the permission channel. `wait` is a third kind — dispatched
  // through the write path (index.cjs, since only kind 'read' takes the read path), so a worker with
  // no owner lands E_NO_OWNER having created nothing, and excluded from READ_METHODS/WRITE_METHODS
  // below so the client's "may have committed" write-timeout advice never fires for it.
  'permission.request': { roles: ['worker'], kind: 'write', fn: permission.request },
  'permission.list': { roles: ALL, kind: 'read', fn: permission.list },
  'permission.decide': { roles: ['operator', 'orchestrator', 'worker'], kind: 'write', fn: permission.decide },
  'permission.wait': { roles: ['worker'], kind: 'wait', fn: permission.wait },

  // 0.4.0, ADR 0072: the policy step store. claim and finish are the run manager's (harness channel, checked inside); list is a read.
  'policy.claim': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./policy-steps.cjs', 'claim') },
  'policy.finish': { roles: ORCH_OR_OPERATOR, kind: 'write', fn: lazy('./policy-steps.cjs', 'finish') },
  'policy.list': { roles: ALL, kind: 'read', fn: lazy('./policy-steps.cjs', 'list') },
  'policy.log': { roles: ORCH_OR_OPERATOR, kind: 'read', fn: lazy('./policy-log.cjs', 'list') }, // the step log with each turn's cost, newest N
  'policy.revisions': { roles: ALL, kind: 'read', fn: lazy('./policy-revisions.cjs', 'revisions') }, // ADR 0073: the plan revision of each task version, for an amend's lift of a halt; the method refuses a run's worker
};

// The methods that read or write memory rows and are refused when the run's memory is off.
const MEMORY_OFF_REFUSED = new Set(['memory.store', 'memory.delete', 'memory.search', 'memory.get', 'memory.list', 'memory.timeline', 'memory.get_many', 'memory.setStatus', 'memory.noteResolve', 'memory.embedNote', 'memory.summaries']);

const METHOD_NAMES = Object.keys(METHODS);
const READ_METHODS = new Set(METHOD_NAMES.filter(m => METHODS[m].kind === 'read'));
const WRITE_METHODS = new Set(METHOD_NAMES.filter(m => METHODS[m].kind === 'write'));

function validateCaller(caller) {
  if (!caller || typeof caller !== 'object') throw err('E_ARGS', 'every call needs a caller identity taken from the process arguments');
  if (!ROLES.includes(caller.role)) throw err('E_ARGS', `caller.role must be one of ${ROLES.join(', ')}, and this call carried ${JSON.stringify(caller.role)}`);
  if (typeof caller.run_id !== 'string' || !caller.run_id) throw err('E_ARGS', 'caller.run_id must be the run id this process was launched with');
  if (caller.role === 'worker' && (typeof caller.worker_id !== 'string' || !caller.worker_id)) {
    throw err('E_ARGS', 'a worker-role caller must carry the worker_id it was launched with, because a worker cannot name itself');
  }
  if (caller.channel !== undefined && caller.channel !== 'tool' && caller.channel !== 'harness' && caller.channel !== 'keepalive') {
    throw err('E_ARGS', `caller.channel must be tool, harness or keepalive, and this call carried ${JSON.stringify(caller.channel)}`);
  }
  // ADR 0072 decision 3: the step a call acts for is named by the harness view alone (core-views.cjs policyAs); no other channel carries one.
  if (caller.policy_step !== undefined && (caller.channel !== 'harness' || !Number.isInteger(caller.policy_step) || caller.policy_step <= 0)) {
    throw err('E_ARGS', 'caller.policy_step belongs to the harness channel and is the seq of an open policy claim; this call carried one it may not', { channel: caller.channel || 'tool' });
  }
  // ADR 0054 amendment 1: the worker adapter's lease keep-alive (lease-keepalive.cjs), a timer of belay's, not the model.
  if (caller.channel === 'keepalive' && caller.role !== 'worker') throw err('E_ARGS', 'the keepalive channel belongs to a worker adapter (its lease keep-alive)', { role: caller.role });
  if (caller.channel === 'harness' && caller.role !== 'orchestrator' && caller.role !== 'operator') {
    throw err('E_ARGS', 'the harness channel belongs to belay run: the run manager (the orchestrator adapter) and the run-end jobs (the run process)', { role: caller.role });
  }
  return caller;
}

// Audit D42: an ended run takes no write from a process launched for it, orchestrator adapter or worker. The run process
// (role operator) is not bound by this: it ends the run, then closes, scrubs and sweeps it. run.attach keeps its own refusal
// (and the operator's re-run opens the next epoch), and run.end is not refused here: a repeated run.end is the run
// process's own business (run.end sees the ended row itself).
const ENDED_RUN_EXEMPT = new Set(['run.attach', 'run.end']);

class Engine {
  // `owner` is set only when this engine belongs to the process that holds the lock; `establishedBy`
  // says how the rows behind a read were obtained ('owner', 'copy' or 'none').
  constructor({ dataDir, store, getEmbedder = null, owner = null, establishedBy = 'copy', embedderFailure = null, memoryOffFn = null }) {
    this.dataDir = dataDir;
    this.store = store;
    // ADR 0054 amendment 1: when this engine last served each worker, in memory only (no store write per call), and when it
    // started: a review grant's snapshot is late if its worker called the core between the grant and the attach, and its
    // time is unknown if the grant came before this engine did.
    this.startedAt = Date.now();
    this.workerCalls = new Map();
    // A provider, not a loaded model: the embedding library is reached only by a call that needs a
    // vector, and an engine reading a copy of the store has no way to get one at all.
    this._getEmbedder = getEmbedder;
    this.owner = owner;
    // The run's memory-off test for an engine with no owner (a copy-fallback read in the run process; ADR 0034 amendment 1).
    this._memoryOffFn = memoryOffFn;
    this.establishedBy = establishedBy;
    // Why the owner could not be asked for a vector on this read ({ code, message }): set by a copy read that fell
    // back from a wedged or still-loading owner, so a hybrid search reports that cause and not "no embedder".
    this.embedderFailure = embedderFailure;
    // build step 6d: in-process waiters for `permission.wait`, keyed by permission id — meaningful only
    // on the live owner's engine; a copy's engine has an empty map and nothing to resolve.
    this.waiters = new Map();
    // The held-note guard (held-guard.cjs): installed on the store, loaded on its first guarded write, so no read path loads it.
    if (store && typeof store === 'object') store.guard = (op, id, detail) => require('./held-guard.cjs').check(this, op, id, detail);
  }

  // ADR 0034 amendment 1: under on_embedder_failure `off`, once an embedder failure has turned the run's memory off (the owner's
  // `memoryOff()`, set by belay run), the memory methods that read or write rows refuse, and memory.index answers an empty block.
  // The run's own receipts (memory.recordEvent, memory.events) and the ordinary run, task and worker methods are not memory.
  memoryOff(method) {
    const o = this.owner && this.owner.opts;
    const test = o && typeof o.memoryOff === 'function' ? o.memoryOff : this._memoryOffFn;
    if (typeof test !== 'function' || !test()) return null;
    if (method === 'memory.index') return 'empty';
    return MEMORY_OFF_REFUSED.has(method) ? 'refuse' : null;
  }

  // The run's on_embedder_failure mode as the owner's guard has it now, canonical; the default when none is set.
  embedderMode() {
    const o = this.owner && this.owner.opts;
    const raw = o && typeof o.embedderMode === 'function' ? o.embedderMode() : null;
    return raw === 'continue' ? 'keyword' : (raw === 'stop' || !raw) ? 'required' : raw; // the module that owns the mode names stay out of the read path's imports
  }

  addWaiter(id, resolve) {
    if (!this.waiters.has(id)) this.waiters.set(id, new Set());
    this.waiters.get(id).add(resolve);
  }

  removeWaiter(id, resolve) {
    const set = this.waiters.get(id);
    if (!set) return;
    set.delete(resolve);
    if (!set.size) this.waiters.delete(id);
  }

  // Called by permission.decide once its transaction has committed: every waiter registered for this
  // id is woken with the verdict row it just wrote, and the id's entry is cleared.
  resolveWaiters(id, row) {
    const set = this.waiters.get(id);
    if (!set) return;
    this.waiters.delete(id);
    for (const resolve of set) resolve(row);
  }

  // Owner.stop() calls this right after its in-flight-controls wait and before timers are cleared, so
  // no permission.wait outlives the owner: every waiter, for every id, is resolved with a settle
  // marker rather than left to hang past the process that alone could ever answer it.
  settleWaiters() {
    for (const [id, set] of this.waiters) {
      for (const resolve of set) resolve(null);
    }
    this.waiters.clear();
  }

  getEmbedder() {
    if (!this._getEmbedder && this.embedderFailure) {
      return Promise.reject(err(this.embedderFailure.code, `the owner could not be asked for a vector: ${this.embedderFailure.message}`));
    }
    if (!this._getEmbedder) {
      return Promise.reject(err('E_NO_EMBEDDER', 'no owner answered, so this read fell back to a copy of the store and has no embedder; supply a vector with the call'));
    }
    return this._getEmbedder();
  }

  // The identity every written row carries: a worker writes under its worker id, anyone else under its
  // role. api.md §3, memory defaults.
  writtenBy(caller) { return caller.role === 'worker' ? caller.worker_id : caller.role; }

  // ADR 0044 decision 6: the writer a memory row records. The channel is set by the process that built the caller,
  // never by an argument: the run manager's frozen harness caller is `harness`; a tool call is the model's role.
  memoryWriter(caller) {
    if (caller.channel === 'harness') return 'harness';
    return caller.role === 'worker' ? `worker:${caller.worker_id}` : caller.role;
  }

  noteWrite() { if (this.owner && this.owner.noteWrite) this.owner.noteWrite(); }

  ownerFact() {
    if (this.owner) return { pid: process.pid, pipe: this.owner.pipe, alive: true, established_by: 'this process holds the lock (in-process)' };
    const lock = readOwnerLock(this.dataDir);
    if (!lock) return { pid: null, pipe: pipeName(this.dataDir), alive: false, established_by: 'no owner.lock in the data dir' };
    return { pid: lock.pid, pipe: lock.pipe || pipeName(this.dataDir), alive: pidAlive(lock.pid), established_by: 'owner.lock pid check' };
  }

  // Audit D42: refuse a write from a process launched for a run that has ended. Dispatch checks it once, before the method
  // runs; a method that awaits before it writes (task.evaluate's commands, a release's or a store's embedding) checks again,
  // synchronously, in the same tick as its write, so a run.end that committed while it waited is seen. The run process
  // (role operator) is never bound by it.
  assertRunOpen(caller, method = 'write') {
    if (caller.role === 'operator') return;
    const run = require('./rows.cjs').current(this.store, 'run', caller.run_id);
    if (run && run.ended_at != null) {
      throw err('E_ARGS', `${method}: run ${caller.run_id} has already ended, so a ${caller.role} launched for it writes nothing; nothing was written`, { method, run_id: caller.run_id, ended_at: run.ended_at, role: caller.role, run_ended: true });
    }
    return run; // read for every such write, so dispatch can say that the run is paused (paused-run.cjs) without another read
  }

  async handle(method, params) {
    const spec = METHODS[method];
    if (!spec) throw err('E_ARGS', `${method} is not a Core API method`, { method });
    const p = params || {};
    const caller = validateCaller(p.caller);
    // Stamped at the start and again at the finish, so a call that spans a grant counts; the adapter's keep-alive is not the model.
    const stamp = caller.role === 'worker' && caller.worker_id && caller.channel !== 'keepalive' ? () => this.workerCalls.set(caller.worker_id, Date.now()) : null;
    if (stamp) stamp();
    try { return await this._dispatch(method, spec, caller, p); } finally { if (stamp) stamp(); }
  }

  async _dispatch(method, spec, caller, p) {
    if (!spec.roles.includes(caller.role) && !(spec.harnessGuard && spec.harnessGuard(this, caller, p))) {
      throw err('E_ROLE', `${method} is available to ${spec.roles.join(', ')} and this call came from role ${caller.role}`, { method, role: caller.role, allowed: spec.roles });
    }
    const args = { ...p };
    delete args.caller;
    if (method.startsWith('memory.')) require('./memory-reach.cjs').normalizeArgs(args); // one spelling per namespace before any routing or reach check
    const run = spec.kind === 'write' && !ENDED_RUN_EXEMPT.has(method) ? this.assertRunOpen(caller, method) : null;
    // ADR 0072 decision 3: a call made for a policy step is made under an open claim, whatever the method: a finished or foreign claim stamps nothing.
    if (spec.kind === 'write') require('./policy-stamp.cjs').openClaim(this, caller);
    const off = this.memoryOff(method);
    if (off === 'refuse') throw err('E_LEVER_OFF', `${method}: notes are off for this run (on_embedder_failure off, after an embedder failure), so nothing is read or written through them`, { lever: 'on_embedder_failure' });
    if (off === 'empty') return { text: '', bytes: 0, row_ids: [], dropped: 0, over_budget: false, sha256: require('node:crypto').createHash('sha256').update('', 'utf8').digest('hex'), considered: 0, excluded_already_injected: 0, memory_off: true };
    const t0 = Date.now();
    // A write method runs inside its caller's context (held-guard.cjs), which follows it across its awaits and reaches no other call.
    const out = spec.kind === 'write' ? await require('./held-guard.cjs').runAs(caller, () => spec.fn(this, caller, args)) : await spec.fn(this, caller, args);
    // ADR 0050 decision 4: a row written in a run whose pinned routing has heavy embedders is embedded by each of them before the call returns.
    if (spec.kind === 'write' && this.owner && this.owner.stopped !== true) { const HN = require('./heavy-notes.cjs'); if (HN.feeds(method)) await HN.afterWrite(this, caller, method, undefined, t0); }
    if (run && run.paused_at != null) return require('./paused-run.cjs').told(method, run, out);
    return out;
  }
}

module.exports = { Engine, METHODS, METHOD_NAMES, READ_METHODS, WRITE_METHODS, validateCaller };
