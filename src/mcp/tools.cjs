// tools.cjs — the tools of ADR 0010 §2 as amended by ADR 0015 and ADR 0040 §4, their schemas, and the
// route each one takes into the Core API or the RunManager. `toolsFor(role)` returns exactly what `tools/list` sends for that role:
// the ten both-role tools plus that role's own. ROUTES is kept separate from the schemas so that no
// routing field is ever serialised into the listing, which is measured against the ADR 0010 §5 budget
// (20,480 bytes orchestrator since ADR 0010 amendment 16, 7,168 bytes worker since amendment 6). Descriptions say what the tool returns as proof;
// a refusal says its own remedy in its error, so it is not repeated here; nothing else, because every byte is a per-turn tax on the orchestrator's context.
//
// Two places where ADR 0010 disagrees with itself or with src/core/api.md, resolved in favour of the
// §2 table and the contract, and reported to the lead:
//   - §5 prose says the worker role lists ten tools; the §2 table gave it twelve. ADR 0010 amendment 14 takes lease_renew,
//     checkpoint_write, status and memory_stats off the worker listing: lease_release is its one own tool.
//   - §2 routes worker_stop to `run.stopWorker` or `run.kill` by mode; api.md §5 gives one RunManager
//     method, `stop({ worker_id, mode, timeout_ms })`. The contract wins; `mode` is required.
'use strict';

const { isJobId } = require('../run/job-prefixes.cjs'); // pure
const { KNOWLEDGE_PREFIX, isReservedWorkerId } = require('../core/reserved-ids.cjs'); // pure
const { isPathId, pathIdMessage } = require('../core/path-id.cjs'); // pure
const NOTES = require('./tools-notes.cjs'); // ADR 0047: the listing of a worker whose run has the notes lever on
const { S, str, int, num, bool, DEBUG, strs } = require('./tools-schema.cjs');
const { ORCHESTRATOR } = require('./tools-orchestrator.cjs');

// name -> { role, via, method }. `via` is 'core' (a dotted Core method), 'run' (a RunManager method),
// 'compose' (a core write and its follow-up, compose.cjs) or 'briefing' (the one tool that composes two Core calls into { line, doc }).
const ROUTES = {
  memory_store: { role: 'both', via: 'core', method: 'memory.store' },
  memory_retrieve: { role: 'both', via: 'core', method: 'memory.get' },
  memory_search: { role: 'both', via: 'core', method: 'memory.search' },
  // ADR 0040 §4: the timeline around one row, and the orchestrator's status-with-receipt hand.
  memory_timeline: { role: 'both', via: 'core', method: 'memory.timeline' },
  memory_verify: { role: 'orchestrator', via: 'core', method: 'memory.setStatus' },
  memory_list: { role: 'both', via: 'core', method: 'memory.list' },
  memory_delete: { role: 'both', via: 'core', method: 'memory.delete' },
  memory_stats: { role: 'orchestrator', via: 'core', method: 'memory.stats' }, // likewise (the knowledge agent lists it by its own table)
  status: { role: 'orchestrator', via: 'core', method: 'status.get' }, // ADR 0010 amendment 14: not listed to a worker
  task_list: { role: 'both', via: 'core', method: 'task.list' },
  briefing: { role: 'both', via: 'briefing', method: 'continuity.resumeLine+resumeDoc' },
  worker_spawn: { role: 'orchestrator', via: 'compose', method: 'spawn' }, // ADR 0058: the run manager's spawn, compact by default
  worker_message: { role: 'orchestrator', via: 'run', method: 'message' },
  worker_stop: { role: 'orchestrator', via: 'run', method: 'stop' },
  worker_restart: { role: 'orchestrator', via: 'run', method: 'restart' },
  worker_pause: { role: 'orchestrator', via: 'run', method: 'pause' }, // answered by pause-tools.cjs, which builds the caller from the adapter's identity
  worker_resume: { role: 'orchestrator', via: 'run', method: 'resume' },
  task_create: { role: 'orchestrator', via: 'compose', method: 'create' }, // ADR 0058 (B4): warns when no check is declared
  // ADR 0058: the assign, then the task sent to the worker (compose.cjs).
  task_assign: { role: 'orchestrator', via: 'compose', method: 'assign' },
  // ADR 0010 amendment 3: the only way an orchestrator over MCP can write `done` and clear a dependency.
  task_evaluate: { role: 'orchestrator', via: 'compose', method: 'evaluate' }, // ADR 0058: then stop_idle_on_done (compose.cjs)
  fix_from_review: { role: 'orchestrator', via: 'compose', method: 'fixFromReview' }, // ADR 0058 decision 3; with worker_id, the fix is assigned and told at once (compose.cjs)
  task_cancel: { role: 'orchestrator', via: 'compose', method: 'cancel' }, // ADR 0058 decision 7: then the lease holder is told
  worker_last_reply: { role: 'orchestrator', via: 'compose', method: 'lastReply' }, // ADR 0058 (B11): read from the recorded stream
  // ADR 0053: a task's own worktree and branch (action remove routes to task.worktreeRemove, belay-mcp.cjs), and the merge step.
  task_worktree: { role: 'orchestrator', via: 'core', method: 'task.worktreeCreate' },
  integrate: { role: 'orchestrator', via: 'core', method: 'integration.merge' },
  // Retired: no longer listed, and a call is refused with its remedy (ORCHESTRATOR_RETIRED, belay-mcp.cjs callTool). The route stays only so the
  // name is a known one; the refusal comes before it is used. The run manager's own per-worker wait (manager.wait) is internal.
  worker_wait: { role: 'orchestrator', via: 'run', method: 'wait' },
  lease_release: { role: 'worker', via: 'core', method: 'lease.release' },
  // ADR 0047 decision 4: listed only for a worker whose run has the notes lever on (tools-notes.cjs); the core refuses E_LEVER_OFF otherwise.
  memory_note_resolve: { role: 'worker', via: 'core', method: 'memory.noteResolve' },
  // ADR 0047 decision 1: listed for the orchestrator of a notes run only; callable by either role, the core refuses E_LEVER_OFF otherwise.
  memory_summaries: { role: 'both', via: 'core', method: 'memory.summaries' },
  // Wave 4: the refuted-note wake carries ids; the reasons are read here. Orchestrator only.
  memory_note_refutation: { role: 'orchestrator', via: 'core', method: 'memory.noteRefutation' },
  // The operator asks the orchestrator to mark a note incorrect: the same hold a worker's report makes. Listed with the notes lever.
  memory_report: { role: 'orchestrator', via: 'core', method: 'memory.noteReport' },
  // build step 6d, ADR 0020 decisions 1 and 5: the worker adapter's own prompt tool (listed only for
  // an adapter launched with --permit, never through toolsFor, and hidden from the model — measured in
  // ADR 0020's evidence table) and the orchestrator's window and hand on the same channel.
  permit: { role: 'worker', via: 'permit', method: 'permission.request+wait' },
  permission_list: { role: 'orchestrator', via: 'core', method: 'permission.list' },
  permission_decide: { role: 'orchestrator', via: 'core', method: 'permission.decide' },
  // ADR 0043 decision 1: listed only when the run's knowledge_agent lever is on (toolsFor's knowledge option);
  // with the lever off the manager refuses it E_LEVER_OFF, and the listing never mentions it.
  knowledge_ask: { role: 'orchestrator', via: 'run', method: 'ask' },
  // ADR 0054 decision 2: belay runs these git reads with its own argv (git-read.cjs); the orchestrator's shell is the alternative.
  git_read: { role: 'orchestrator', via: 'git', method: 'gitRead' },
};

const BOTH = [
  {
    name: 'memory_store',
    description: 'Store one entry. Returns the row written: id, action, namespace, worker id.',
    inputSchema: S({
      text: str('One self-contained statement'),
      namespace: str('Default: this run only; later runs see it only with project_writes on'),
      type: { type: 'string', enum: ['fact', 'episode', 'procedure'] },
      tags: strs(),
      provenance: str('Source, e.g. a path'),
      supersedes: str('id this replaces'),
      title: str('One line, at most 160 bytes'),
      ttl_seconds: num(),
    }, ['text']),
  },
  {
    name: 'memory_retrieve',
    description: 'Fetch entries by id, or by ids (max 50). Returns rows without vectors, or found false; ids keeps the order asked and names the missing.',
    inputSchema: S({ id: str(), ids: strs() }),
  },
  {
    name: 'memory_search',
    description: 'Search memory. Query with one short task line for what you will do, naming files or symbols; several short queries beat one long one. view index: ids and titles only. Result names modes_run, modes_failed, absence_established (true only if both ran and none reached the relevance floor).',
    inputSchema: S({
      query: str(),
      namespace: str(),
      k: int('default 10'),
      min_score: num(),
      include_superseded: bool(),
      mode: { type: 'string', enum: ['semantic', 'keyword', 'hybrid'] },
      view: { type: 'string', enum: ['debug', 'index'] },
      filter: { type: 'object' },
      order: { type: 'string', enum: ['score', 'newest', 'oldest'] },
      offset: int(),
    }, ['query']),
  },
  {
    name: 'memory_timeline',
    description: 'Entries around one entry, oldest first: anchor, before, after, scope.',
    inputSchema: S({
      anchor_id: str(),
      before: int('default 5'),
      after: int('default 5'),
      scope: { type: 'string', enum: ['task', 'worker', 'run', 'namespace'] },
    }, ['anchor_id']),
  },
  {
    name: 'memory_list',
    description: 'List recent entries in a namespace.',
    inputSchema: S({ namespace: str(), limit: int(), offset: int() }),
  },
  {
    name: 'memory_delete',
    description: 'Delete one entry by id. Returns id and whether a row was deleted.',
    inputSchema: S({ id: str() }, ['id']),
  },
  {
    name: 'memory_stats',
    description: 'Row counts plus the owner pid, pipe and whether it answered.',
    inputSchema: S({}),
  },
  {
    name: 'status',
    description: 'The liveness ladder: each rung, whether it held and what established it, the run, and this run\'s workers, each with pid_alive, last-event age, turns, tokens and cost. last_done: the done wake\'s result.',
    inputSchema: S({ deep: bool('Also query the substrate registry; slower'), done_full: bool('Closing report.'), steps_since: int('List policy steps after this seq: the last #seq you saw, 0 for all') }),
  },
  {
    name: 'task_list',
    description: 'Tasks with their current lease holder and expiry, whether that holder\'s pid is alive, and the last checkpoint id and time.',
    inputSchema: S({ states: strs('open, assigned, released or done') }),
  },
  {
    name: 'briefing',
    description: 'Resume material rebuilt from the store: line (max 400 bytes) and doc (max 4096), anything a worker said labelled unverified. Give worker_id or task_id.',
    inputSchema: S({ worker_id: str(), task_id: str() }),
  },
];

// The orchestrator's task_list (ADR 0058 amendment 3): compact rows by default (views.cjs), one task's detail by task_ids,
// the core's rows with view debug. The worker's listing keeps the plain one above, so its bytes are unchanged.
const ORCH_TASK_LIST = {
  name: 'task_list',
  description: 'This run\'s tasks: id, state, spec_head, depends_on, branch, lease, last results (failing named), hand-back field names. blocked_by: what holds an unstarted or unmerged task; evaluating, merging: what runs. task_ids: those tasks, of any run, with hand-back and checks whole. view debug: full rows.',
  inputSchema: S({ states: strs('open, assigned, released, done or cancelled'), task_ids: strs(), view: DEBUG }),
};

const WORKER = [
  {
    name: 'lease_release',
    description: 'Release your lease. Returns the task state. result (max 4KB) hands back branch, head, tests, findings; a review sets verdict holds|refuted and summary.',
    inputSchema: S({ lease_id: str(), reason: str(), result: { type: 'object' } }, ['lease_id']),
  },
];

const ROLES = ['orchestrator', 'worker'];

// A worker's listing: the tools both roles share, and its own. status and memory_stats are the orchestrator's (ADR 0010 amendment 14).
const WORKER_LISTED = BOTH.filter((t) => ROUTES[t.name].role === 'both').concat(WORKER);

// ADR 0043 decision 1. Not in ORCHESTRATOR: the listing carries it only for a run whose knowledge_agent lever is
// on, so a run without the lever pays no byte for it. Workers never get it; a worker asks through its result.
const KNOWLEDGE_TOOL = {
  name: 'knowledge_ask',
  description: 'Ask the run\'s knowledge agent about stored notes. Returns answer, cited ids with found and status, uncited_claims. Answers from notes only; unverified rows are marked.',
  inputSchema: S({ question: str() }, ['question']),
};

// build step 6d, ADR 0020 decision 1: the worker adapter's own prompt tool, listed only for an
// adapter launched with --permit (belay-mcp.cjs appends it to toolsFor's own listing, never through
// this function), and measured on this build: the model cannot see it (ADR 0020, the
// measured receipt), so its bytes are never a per-turn tax on the worker's own context and are
// capped separately from ADR 0010 §5's 4,096 byte worker budget.
const PERMIT_TOOL = {
  name: 'permit',
  description: 'Answers a permission prompt from the operator or orchestrator. Called by the substrate itself, never by the model.',
  inputSchema: S({ tool_name: str(), input: { type: 'object' }, tool_use_id: str() }),
};

// ADR 0043 decision 1: the knowledge agent reads memory it did not write, the corpus among it, so its adapter (a
// worker adapter whose argv worker id carries the reserved prefix, which only the harness can give) lists and allows
// the memory read tools and nothing else: no store, no delete, no lease or checkpoint.
// Tools the orchestrator is no longer offered: status carries what memory_stats gave and memory_search has order newest; the wake carries
// what worker_wait returned, and status and task_list are the check. A call is refused with the remedy.
// Workers and the knowledge agent keep their own lists; the core methods stay for the CLI.
const ORCHESTRATOR_RETIRED = ['memory_timeline', 'memory_list', 'memory_delete', 'memory_stats', 'worker_wait'];
const KNOWLEDGE_READ_TOOLS = ['memory_retrieve', 'memory_search', 'memory_timeline', 'memory_list', 'memory_stats'];
const isKnowledgeAgent = (role, workerId) => role === 'worker' && typeof workerId === 'string' && workerId.startsWith('knowledge-');
const isReviewJob = (role, workerId) => role === 'worker' && typeof workerId === 'string' && isJobId(workerId); // belay's read-only jobs (the note review job, the run-close scrubber and archive reviewer): it reads files and lists no belay tool

// `knowledge` (orchestrator only) adds knowledge_ask; omitted or false, the listing is byte-for-byte what it was.
// `workerId` (the adapter's argv) narrows the knowledge agent's listing to its read tools.
// `queries` (orchestrator): whether task_create and worker_spawn list `memory_queries`. They feed the first-message index only, so a run with that lever
// off (the default) is not shown the field; a call that carries it is still accepted (the schema of validateArgs is the full one).
const withoutQueries = (list) => list.map((t) => {
  if (t.name !== 'worker_spawn' && t.name !== 'task_create') return t;
  const { memory_queries, ...properties } = t.inputSchema.properties;
  return { ...t, inputSchema: { ...t.inputSchema, properties } };
});

function toolsFor(role, { knowledge = false, workerId = null, notes = false, queries = false, permissions = false } = {}) {
  if (role === 'orchestrator') {
    const both = BOTH.filter((t) => !ORCHESTRATOR_RETIRED.includes(t.name)).map((t) => (t.name === 'task_list' ? ORCH_TASK_LIST : t));
    // permission_list and permission_decide: only for a run that turns the permission channel on (run lever permission_prompt).
    const own = permissions ? ORCHESTRATOR : ORCHESTRATOR.filter((t) => !PERMISSION_TOOLS.includes(t.name));
    const all = knowledge ? both.concat(own, [KNOWLEDGE_TOOL]) : both.concat(own);
    const base = queries ? all : withoutQueries(all);
    // A notes run: a project memory_store is a note, and memory_verify is gone (notes are disputed by memory_report, never by a status).
    return notes ? base.filter((t) => t.name !== 'memory_verify').map((t) => (t.name === 'memory_store' ? NOTES.memoryStoreNotes(t, 'orchestrator') : t)).concat([NOTES.SUMMARIES, NOTES.NOTE_REFUTATION, NOTES.MEMORY_REPORT]) : base;
  }
  if (isReviewJob(role, workerId)) return [];
  if (isKnowledgeAgent(role, workerId)) return BOTH.filter((t) => KNOWLEDGE_READ_TOOLS.includes(t.name));
  if (role === 'worker') return notes ? NOTES.notesWorkerListing(WORKER_LISTED.map((t) => (t.name === 'memory_store' ? NOTES.memoryStoreNotes(t, 'worker') : t))) : WORKER_LISTED;
  throw Object.assign(new Error(`unknown role ${role}`), { code: 'E_ROLE' });
}

const PERMISSION_TOOLS = ['permission_list', 'permission_decide'];
const permitBytes = () => Buffer.byteLength(JSON.stringify(PERMIT_TOOL), 'utf8');

// Which role may call a tool, without building a listing. Returns 'both', 'orchestrator', 'worker', or
// undefined when the name is not a tool at all.
// Own keys only: `constructor`, `toString` or `__proto__` is not a tool, however a plain object answers it.
const routeOf = (name) => (typeof name === 'string' && Object.prototype.hasOwnProperty.call(ROUTES, name) ? ROUTES[name] : undefined);
const roleOf = (name) => (routeOf(name) ? routeOf(name).role : undefined);
// `notes` (the run has the notes lever on): the orchestrator is not given memory_verify, since a note is disputed by memory_report and never set by a status.
const allows = (role, name, workerId = null, { notes = false } = {}) => {
  if (isReviewJob(role, workerId)) return false;
  if (notes && role === 'orchestrator' && name === 'memory_verify') return false;
  if (role === 'orchestrator' && ORCHESTRATOR_RETIRED.includes(name)) return false;
  if (isKnowledgeAgent(role, workerId)) return KNOWLEDGE_READ_TOOLS.includes(name);
  const r = roleOf(name);
  return r === 'both' || r === role;
};

const BUDGET = { orchestrator: 20480, worker: 7168, permit: 320 }; // ADR 0010 amendment 16: orchestrator 20 KB, worker 7 KB
const listingBytes = (role, opts) => Buffer.byteLength(JSON.stringify(toolsFor(role, opts)), 'utf8');

const BY_NAME = new Map();
for (const t of BOTH.concat(ORCHESTRATOR, WORKER, [KNOWLEDGE_TOOL, NOTES.NOTE_RESOLVE, NOTES.SUMMARIES, NOTES.NOTE_REFUTATION, NOTES.MEMORY_REPORT])) BY_NAME.set(t.name, t);
// `notes` (a notes run's worker adapter): lease_release is the schema that requires `notes`.
// and memory_store is the schema that states a note's fields (the orchestrator's namespace text differs from a worker's).
const schemaOf = (name, notes = false, role = 'worker') => {
  if (notes && name === 'lease_release') return NOTES.LEASE_RELEASE.inputSchema;
  if (notes && name === 'memory_store') return NOTES.memoryStoreNotes(BY_NAME.get(name), role).inputSchema;
  if (role === 'orchestrator' && name === 'task_list') return ORCH_TASK_LIST.inputSchema;
  return (BY_NAME.get(name) || {}).inputSchema;
};

// Optional arguments where an explicit null is refused, not read as absent: the core refuses it too
// (ADR 0010 amendment 3), and the boundary must say the same thing before the call reaches it.
const NO_NULL = { task_evaluate: ['base'] };

// ADR 0040 §4: harness fields on memory_store. They are provenance the run manager passes straight to
// the core, never something a model says (invariant 3), so the boundary refuses them in either role,
// by name, before the core sees them. The schema does not list them, which is why the listing does
// not pay for them either.
const { STAMPS, stampIn } = require('./tools-policy.cjs');
const HARNESS_ONLY = { task_create: STAMPS, task_assign: STAMPS, fix_from_review: STAMPS, integrate: STAMPS, task_evaluate: ['trigger', 'cancel_key'], memory_store: ['task_id', 'turn', 'source', 'embed', 'body', 'worker_id'], worker_spawn: ['native_memory', 'tools', 'sandbox', 'max_budget_usd'] }; // worker_spawn: native_memory is the eval driver's lever (ADR 0024 amendment 3); tools is the built-in list, which only allowed_tools may narrow (amendment 4); sandbox is a Codex worker's sandbox mode and max_budget_usd a job worker's spend cap, both the harness's. permission_prompt and permit_wait_ms stay open: ADR 0020 decision 1 makes the permission channel optional per spawn, and decision 5 has the orchestrator answer its requests
// Tools that take exactly the properties their schema names: memory_store's row is written from its arguments, so an
// unnamed one (an id, a created_at, a vector and its model) would reach the core as if the harness had chosen it.
const CLOSED = new Set(['memory_store', 'briefing', 'worker_pause', 'worker_resume', 'worker_stop', 'worker_message', 'worker_last_reply']); // a pause's caller is the adapter's own, so a `by` argument is refused by name
// ADR 0043 decision 1: the knowledge agent's id, knowledge-<run>, is the harness's. A worker the orchestrator named
// with that prefix would be taken for the agent (or block it), so a caller-chosen id with it is refused.
const RESERVED_WORKER_PREFIX = KNOWLEDGE_PREFIX;
const MAX_IDS = 50;

// The model is a boundary, so the required fields and the declared type of each named top-level
// property are checked here rather than left for the core to discover. Properties the schema does not
// name are passed through untouched: the core owns what it accepts, and this is not a JSON Schema
// implementation. Throws E_ARGS naming the field.
function validateArgs(name, args, { notes = false, role = 'worker' } = {}) {
  const schema = schemaOf(name, notes, role);
  if (!schema) return args;
  const a = args || {};
  const bad = (message, detail) => { throw Object.assign(new Error(message), { code: 'E_ARGS', detail }); };
  if (typeof a !== 'object' || Array.isArray(a)) bad(`${name} takes an object of arguments`, { tool: name });
  for (const k of HARNESS_ONLY[name] || []) {
    if (Object.prototype.hasOwnProperty.call(a, k)) bad(`${name}: ${k} is a harness field and cannot be set from a tool call`, { tool: name, field: k, reason: 'harness_only' });
  }
  if (name === 'task_create') { // a batch item is a task too: its stamps are refused by name as the top level's are
    const st = stampIn(a);
    if (st && st.item !== undefined) bad(`task_create: tasks[${st.item}].${st.field} is a harness field and cannot be set from a tool call`, { tool: name, field: st.field, item: st.item, reason: 'harness_only' });
  }
  if (CLOSED.has(name)) {
    const extra = Object.keys(a).find((k) => !Object.prototype.hasOwnProperty.call(schema.properties || {}, k));
    if (extra !== undefined) bad(`${name}: ${extra} is not one of its arguments`, { tool: name, field: extra, reason: 'unknown_field' });
  }
  // A worker id becomes a directory under the data dir: every tool that names one refuses a bad id before anything is read or written.
  for (const k of ['worker_id']) {
    if (a[k] !== undefined && a[k] !== null && (schema.properties || {})[k] && !isPathId(a[k])) bad(`${name}: ${pathIdMessage(k, a[k])}`, { tool: name, field: k, reason: 'bad_id' });
  }
  if (Array.isArray(a.worker_ids) && a.worker_ids.some((x) => !isPathId(x))) bad(`${name}: worker_ids has an id that is not valid: use ${require('../core/path-id.cjs').PATH_ID_GRAMMAR}`, { tool: name, field: 'worker_ids', reason: 'bad_id' });
  if (name === 'worker_spawn' && typeof a.worker_id === 'string' && isReservedWorkerId(a.worker_id)) {
    bad(`worker_spawn: worker ids starting ${RESERVED_WORKER_PREFIX}, notereview-, scrub- or archreview- are reserved for belay's own workers`, { tool: name, field: 'worker_id', reason: 'reserved', prefix: RESERVED_WORKER_PREFIX });
  }
  for (const k of schema.required || []) {
    if (a[k] === undefined || a[k] === null) bad(`${name} needs ${k}`, { tool: name, missing: k });
  }
  // ADR 0061: an amend keeps the task\'s spec unless it names a new one, so only a create needs it.
  if (name === 'task_create' && a.amend !== true && a.tasks === undefined && a.merge_checks === undefined && (a.spec === undefined || a.spec === null)) bad('task_create needs spec', { tool: name, missing: 'spec' });
  if (name === 'memory_retrieve') {
    const hasId = a.id !== undefined && a.id !== null;
    const hasIds = a.ids !== undefined && a.ids !== null;
    if (!hasId && !hasIds) bad('memory_retrieve needs id or ids', { tool: name, missing: 'id' });
    if (hasId && hasIds) bad('memory_retrieve takes id or ids, not both', { tool: name, field: 'ids' });
  }
  for (const [k, spec] of Object.entries(schema.properties || {})) {
    const v = a[k];
    if (v === null && (NO_NULL[name] || []).includes(k)) bad(`${name}: ${k} must be ${spec.type}, not null`, { tool: name, field: k, expected: spec.type });
    if (v === undefined || v === null) continue;
    const t = spec.type;
    const typeOk = (x) => x === 'null' ? v === null : x === 'string' ? typeof v === 'string'
      : x === 'integer' ? Number.isInteger(v)
        : x === 'number' ? typeof v === 'number'
          : x === 'boolean' ? typeof v === 'boolean'
            : x === 'array' ? Array.isArray(v)
              : x === 'object' ? (typeof v === 'object' && !Array.isArray(v))
                : true;
    const ok = Array.isArray(t) ? t.some(typeOk) : typeOk(t); // a type list (task_create worktree, policy) holds when any member does
    if (!ok) bad(`${name}: ${k} must be ${[].concat(t).join(' or ')}`, { tool: name, field: k, expected: t });
    if (spec.enum && !spec.enum.includes(v)) bad(`${name}: ${k} must be one of ${spec.enum.join(', ')}`, { tool: name, field: k, expected: spec.enum });
  }
  if (name === 'memory_retrieve' && Array.isArray(a.ids)) {
    if (a.ids.length < 1 || a.ids.length > MAX_IDS) bad(`memory_retrieve: ids must hold 1 to ${MAX_IDS} ids, got ${a.ids.length}`, { tool: name, field: 'ids', max: MAX_IDS });
    const i = a.ids.findIndex((x) => typeof x !== 'string' || x === '');
    if (i >= 0) bad(`memory_retrieve: ids[${i}] must be a non-empty string`, { tool: name, field: 'ids', index: i });
  }
  return a;
}

module.exports = { toolsFor, roleOf, routeOf, allows, schemaOf, validateArgs, ROUTES, ROLES, BUDGET, listingBytes, PERMIT_TOOL, permitBytes, HARNESS_ONLY, KNOWLEDGE_TOOL, KNOWLEDGE_READ_TOOLS, ORCHESTRATOR_RETIRED, RESERVED_WORKER_PREFIX };
