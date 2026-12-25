#!/usr/bin/env node
// belay-mcp.cjs — the MCP stdio adapter, one process per orchestrator session and one per worker.
// Identity is built from argv once, at startup, into `caller`, and handed to openCore. Nothing in any
// request can change it (ADR 0010 §1, invariant 3). `initialize` is answered without touching the
// store, because Claude Code and Codex block on it; the core is opened lazily on the first tool call
// and the run manager is created lazily on the first worker tool. An orchestrator adapter settles the
// epoch with run.attach before it answers its first tool call about a store that already exists, so
// `status` never reports the previous epoch's rows as current (see settleEpoch).
//
// Usage: node belay-mcp.cjs --role orchestrator|worker --run <id> --data <dir>
//                           [--worker-id <id>] [--no-embed] [--log <file>]
'use strict';

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const path = require('node:path');

const { ORCHESTRATOR_RETIRED, WORKER_RETIRED, toolsFor, routeOf, allows, roleOf, validateArgs, PERMIT_TOOL } = require('./tools.cjs');
const { createPermit } = require('./permit.cjs');
const { createLogWriter } = require('./log-writer.cjs');
// build step 6c: the worker adapter's own pipe, always the real implementation (never swapped by
// BELAY_FAKE_CORE, which only ever stands in for src/core and src/run/manager.cjs) — it touches
// nothing but net and src/core/lock.cjs, so it costs a worker-role adapter nothing on its own read
// path either.
const { createWorkerControl } = require('../run/control.cjs');
const { createKnowledgeGate } = require('./knowledge-gate.cjs');
const { withDataNotice } = require('./data-notice.cjs'); // invariant 8: a result that holds a note names itself data
const { parseArgv, die } = require('./argv.cjs'); // identity from argv only; moved out to keep this file short

const SERVER_NAME = 'belay';
const SERVER_VERSION = '0.7.0';
const DEFAULT_PROTOCOL = '2025-06-18';

const opts = parseArgv(process.argv.slice(2));
const CALLER = Object.freeze({
  role: opts.role,
  ...(opts.workerId ? { worker_id: opts.workerId } : {}),
  run_id: opts.runId,
  pid: process.pid,
});

// ---------------------------------------------------------------- wire log

const wlog = createLogWriter(opts.logFile); // bounded, asynchronous: src/mcp/log-writer.cjs


const send = (o) => {
  const s = JSON.stringify(o);
  wlog('>>', s);
  process.stdout.write(`${s}\n`);
};

// ---------------------------------------------------------------- lazy core and run manager

// BELAY_FAKE_CORE is honoured only when set, and only names a module exporting the same shape as
// src/core/index.cjs (openCore, and optionally createRunManager). It exists so the tool routing can be
// driven without a store; nothing reads it in production.
const REPO_TESTS = `${path.resolve(__dirname, '..', '..').split('\\').join('/')}/tests/`;

// Test-only injection points, both resolved at module load so a bad value fails before a client ever
// connects, and neither able to change role, worker id or run id. BELAY_FAKE_CORE is additionally
// confined to this repo's own tests/ directory: the variable is inherited by every child process, so
// without the guard a stray value anywhere up the tree would silently replace src/core in a
// production worker adapter.
const fakePath = (() => {
  const raw = process.env.BELAY_FAKE_CORE;
  if (!raw) return null;
  const resolved = path.resolve(raw).split('\\').join('/');
  if (!resolved.startsWith(REPO_TESTS)) die(`BELAY_FAKE_CORE must name a fixture under ${REPO_TESTS}, got ${resolved}`);
  return resolved;
})();

const FAKE_PATHS = (() => {
  const raw = process.env.BELAY_FAKE_PATHS;
  if (!raw) return {};
  let v;
  try { v = JSON.parse(raw); } catch (e) { return die(`BELAY_FAKE_PATHS is not valid JSON: ${e.message}`); }
  // A scalar or an array parses but would spread into nothing, so the run manager would silently get
  // the host binaries instead of the fixtures a test named. Both malformed shapes fail at startup.
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return die(`BELAY_FAKE_PATHS must be a JSON object of path overrides, got ${Array.isArray(v) ? 'an array' : typeof v}`);
  }
  return v;
})();
const coreModule = () => (fakePath ? require(path.resolve(fakePath)) : require('../core/index.cjs'));
const runModule = () => {
  if (fakePath) {
    const m = require(path.resolve(fakePath));
    if (m.createRunManager) return m;
  }
  return require('../run/index.cjs');
};

let core = null;
let corePromise = null;
let runManager = null;
let workerControl = null;
let runPromise = null;
let attachPromise = null;
let ATTACH = null;

// ADR 0045 decision 2: the session key the owner handed this adapter at its bind. Memory only: never a file, the environment, a log or argv.
let BIND_KEY = null;

function openCoreOnce() {
  if (!corePromise) {
    corePromise = Promise.resolve()
      // An orchestrator adapter that elects the owner keeps it for the session, so its owner is long-lived (ADR 0053 amendment 2).
      .then(() => coreModule().openCore({ dataDir: opts.dataDir, caller: CALLER, embed: opts.embed, ...(BIND_KEY ? { key: BIND_KEY } : {}), ...(CALLER.role === 'orchestrator' ? { ownerOpts: { longLived: true } } : {}) }))
      .then((c) => { core = c; return c; })
      .catch((e) => { corePromise = null; throw e; });
  }
  return corePromise;
}

// build step 6d, ADR 0020 decision 1: only when launched with --permit; otherwise 'permit' is refused.
const permit = opts.permit ? createPermit({ openCore: openCoreOnce, caller: CALLER, waitMs: opts.permitWaitMs, log: wlog }) : null;

// ADR 0039: this adapter's own creation time, for run.attach. The process snapshot it reads is started when the client says it is
// initialized (an MCP client sends that before any tool call), never at load: an adapter asked only initialize and tools/list
// starts no process.
let ownCreatedProbe = null;
const ownCreatedNow = () => {
  if (!ownCreatedProbe) ownCreatedProbe = opts.role !== 'worker' ? require('../core/proc-identity.cjs').ownCreatedProbe(process.pid) : async () => null;
  return ownCreatedProbe;
};
function attachOnce(c) {
  if (!attachPromise) {
    attachPromise = ownCreatedNow()().then((adapter_pid_created) => c.run.attach({ adapter_pid: process.pid, adapter_pid_created, orchestrator_pid: process.ppid }))
      .then((att) => {
        // Invariant 5 applied to the adapter's own calls: attach can declare workers dead, and a
        // reattach that did so silently would be a state change nobody can see. Recorded on both
        // channels, and kept for status to carry.
        ATTACH = att;
        // A plan-first orchestrator's first turn may call no worker tool, so nothing would open the run manager and its policy executor: open them now.
        if (opts.role === 'orchestrator' && att && att.run && att.run.policy_default) setImmediate(() => !closing && openRunManagerOnce().catch((e) => wlog('!!', `policy executor start: ${e && e.message}`)));
        // Workers an earlier process of this run left parked can only be brought back through this adapter's pipe, which opens with the run manager.
        else if (opts.role === 'orchestrator' && c.worker && typeof c.worker.list === 'function') {
          Promise.resolve().then(() => c.worker.list({ states: ['paused'] })).then((l) => {
            if (!closing && l && (l.workers || []).some((w) => w.run_id === opts.runId)) return openRunManagerOnce();
          }).catch((e) => wlog('!!', `worker pipe start for parked workers: ${e && e.message}`));
        }
        const dead = (att && att.workers_marked_dead) || [];
        const line = `run.attach epoch=${att && att.epoch} reattached=${att && att.reattached} `
          + `workers_marked_dead=${dead.length}${dead.length ? ` [${dead.join(', ')}]` : ''}`;
        wlog('##', line);
        process.stderr.write(`belay-mcp: ${line}\n`);
        return att;
      })
      .catch((e) => { attachPromise = null; throw e; });
  }
  return attachPromise;
}

const storeExists = () => {
  try { return fs.statSync(`${opts.dataDir}/memory.db`).isFile(); } catch { return false; }
};
// ADR 0041: the run row this adapter's own run.attach returned carries the memory levers, so neither the
// gate (once attached) nor the run manager reads them again: a run at the defaults makes no extra core call.
const attachedRun = () => (ATTACH && ATTACH.run) || null;
const knowledgeListed = createKnowledgeGate({ role: opts.role, runId: opts.runId, storeExists, openCore: openCoreOnce, log: wlog, attachedRun });

// ADR 0009 promises that a new orchestrator session reconstructs the run from the store, and
// `run.attach` is that reconstruction: it opens the next epoch and supersedes every worker row the
// previous epoch left in starting or running whose pid is gone (ADR 0011 §1, methods-run.cjs). While
// it has not run, `status` answers out of the previous epoch: honest, because every such worker
// carries `pid_alive: false`, but not reconciled, and with no `attach` for the session to notice by.
// Attaching only when a worker tool was called meant the reconstruction waited on a call the session
// might never make, so the first thing an operator asks showed last session's rows as current.
//
// The rule now: the orchestrator adapter settles the epoch before it answers anything about a store
// that already exists, and never brings a store into being to answer a question about one that is not
// there. A read against an absent data dir still writes nothing and still answers `stopped`
// (invariant 6, api.md §4). Best effort on the read path: a store that cannot be attached to must not
// take `status` down with it, because a dead system is a valid answer (ADR 0010 §2). A call that
// genuinely needs the run manager attaches unconditionally and propagates the real error.
async function settleEpoch(c) {
  if (opts.role !== 'orchestrator' || ATTACH || !storeExists()) return c;
  try {
    await attachOnce(c);
  } catch (e) {
    const line = `run.attach failed, so the epoch is not settled: ${e && e.message}`;
    wlog('!!', line);
    process.stderr.write(`belay-mcp: ${line}\n`);
  }
  return c;
}

// build step 6c, design item 1: the control is created right after createRunManager resolves and its
// listen() is awaited before this promise resolves, so a listen() rejection rejects openRunManagerOnce
// itself — the tool call that needed the manager fails naming it, and no worker is ever spawned that
// the operator could not reach (`r.spawn` runs only after a caller already has the manager in hand).
function openRunManagerOnce() {
  if (!runPromise) {
    runPromise = openCoreOnce()
      .then((c) => attachOnce(c).then(() => c))
      .then((c) => runModule().createRunManager({
        // ADR 0044 decision 6: the run manager writes memory on the harness channel, the tool router on the tool one.
        // A fixture core has no channel to give.
        core: typeof c.harness === 'function' ? c.harness() : c,
        dataDir: opts.dataDir,
        runId: opts.runId,
        // api.md §1: paths = { mcpBinary? }, defaulting to src/mcp/belay-mcp.cjs resolved from src/run.
        // This process is that binary, so its own path is the authoritative answer and keeps working
        // if belay is installed or run from another checkout, where the default would guess wrong.
        // BELAY_FAKE_PATHS, honoured only when set, merges over it so a test can point the run
        // manager at a fake substrate binary without touching the environment the workers inherit.
        agentDefaults: opts.agentDefaults || null, // the config's agents block, resolved by belay run
        worktree: opts.worktree || null, stopIdleOnDone: !!opts.stopIdleOnDone, permissionPrompt: !!opts.permissionPrompt, allowCommitAttribution: !!(attachedRun() && attachedRun().allow_commit_attribution), // ADR 0043 decision 1; ADR 0058
        memoryLevers: attachedRun() ? require('../run/memory-levers.cjs').leversOfRow(attachedRun()) : null,
        paths: { mcpBinary: __filename.split(path.sep).join('/'), ...FAKE_PATHS },
      }))
      .then(async (r) => {
        const adapterCore = await openCoreOnce(); // ADR 0045 decision 5: the pipe acts only on a ticket this adapter redeems with the owner
        const control = createWorkerControl({ dataDir: opts.dataDir, manager: r, redeem: (a) => adapterCore.ticketRedeem(a), deliver: (a) => COMPOSE.deliverAssigned(a) });
        await control.listen();
        runManager = r; if (opts.role === 'orchestrator') require('./policy-wire.cjs').start({ core: adapterCore, manager: r, opts, run: attachedRun(), log: (m) => wlog('!!', m) }); // ADR 0072: the policy executor
        workerControl = control;
        const line = `worker control pipe=${control.pipe} pid=${process.pid}`;
        wlog('##', line);
        process.stderr.write(`belay-mcp: ${line}\n`);
        return r;
      })
      .catch((e) => { runPromise = null; throw e; });
  }
  return runPromise;
}
const { resolveCoreMethod, fail } = require('./core-method.cjs');
async function callCore(dotted, args, channel = null) {
  const c = await settleEpoch(await openCoreOnce());
  const fn = resolveCoreMethod(channel && typeof c.keepalive === 'function' ? c.keepalive() : c, dotted); // channel: the keep-alive's own (ADR 0054 amendment 1)
  if (!fn) throw fail('E_INTERNAL', `the core exposes no method ${dotted}`, { method: dotted });
  return fn(args);
}

const PAUSE_TOOLS = require('./pause-tools.cjs').createPauseTools({ manager: () => openRunManagerOnce(), caller: CALLER, callCore });
const COMPOSE = require('./compose.cjs').createCompose({ callCore, manager: () => runManager, openManager: () => openRunManagerOnce(), dataDir: opts.dataDir, runId: opts.runId, onPolicy: () => { require('./policy-wire.cjs').arm(); if (!closing) openRunManagerOnce().catch((e) => wlog('!!', `policy executor start: ${e && e.message}`)); } });
// ADR 0053 decision 6: worker_spawn's cwd defaults to the worktree belay made for task_id, and a different one is refused, so a
// worker is never pointed past its task's own tree by a typo. Without a recorded worktree the call is as it was.
async function reviewedWorktree(task) {
  const paths = new Set(), removed = [], foreign = [];
  const norm = (p) => { const x = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? x.toLowerCase() : x; };
  const run = ((await callCore('run.get', {})) || {}).run;
  const project = norm((run && run.project_dir) || '');
  for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
    const w = ((await callCore('task.get', { task_id: id })) || {}).worktree;
    if (!w || !w.path) continue;
    if (w.removed_at) { removed.push(id); continue; }
    if (project && w.repo && norm(w.repo) !== project && !project.startsWith(`${norm(w.repo)}/`)) { foreign.push(id); continue; } // task.create tree_of's rule: only this run's repository
    paths.add(w.path);
  }
  if (paths.size === 1) return { path: [...paths][0] };
  if (foreign.length && !paths.size) return { code: 'E_ROLE', error: `the tree of task ${foreign.join(', ')} is not in this run's repository; another repository is the operator's to name` };
  if (paths.size) return { error: `the tasks under review are in ${paths.size} trees, so no one tree is the reviewed one` };
  if (removed.length) return { error: `the tree of task ${removed.join(', ')} under review was removed, so there is no tree to start the reviewer in` };
  return { error: `review task ${task.id} reviews no task that has a belay worktree` };
}
async function spawnWorktree(args) {
  const a = args || {};
  const task = a.task_id ? (await callCore('task.get', { task_id: a.task_id })) || {} : {};
  const rec = task.worktree;
  const own = rec && rec.path && !rec.removed_at ? rec.path : null;
  if (a.worktree === undefined || a.worktree === null) {
    // A review task has no tree of its own: the spawn names the tree of the task under review as its folder (the prompt says belay resolves it), and a Claude Code reviewer is then started in a home folder with that tree's parent added.
    const reviewed = !own && task.acceptance && task.acceptance.verdict === true ? await reviewedWorktree(task) : null;
    if (reviewed && reviewed.path) return { ...a, worktree: reviewed.path };
    if (reviewed) throw fail(reviewed.code || 'E_ARGS', `worker_spawn: ${reviewed.error}${reviewed.code ? '' : '; pass worktree: the tree the review judges'}`, { tool: 'worker_spawn', missing: 'worktree', task_id: a.task_id });
    if (!own) throw fail('E_ARGS', `worker_spawn needs worktree: ${a.task_id ? `task ${a.task_id} has no belay worktree (task_worktree makes one)` : 'no task_id names one'}`, { tool: 'worker_spawn', missing: 'worktree' });
    return { ...a, worktree: own };
  }
  const same = (x, y) => { const f = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? f(x).toLowerCase() === f(y).toLowerCase() : f(x) === f(y); };
  if (own && !same(a.worktree, own)) throw fail('E_ARGS', `worker_spawn: task ${a.task_id} has its own worktree ${own}; omit worktree or pass that one`, { tool: 'worker_spawn', field: 'worktree', task_worktree: own });
  return a;
}

async function callTool(name, args) {
  const route = routeOf(name);
  if (!route) throw fail('E_ARGS', `no such tool ${name}`, { tool: name });
  let notesOn = opts.role === 'worker' ? !!opts.notes : false;
  // Only these two tools differ in a notes run; any other call must not cause the read of the run row (the attach row answers once the manager has attached).
  if (opts.role === 'orchestrator' && (name === 'memory_verify' || name === 'memory_store')) { await knowledgeListed(); notesOn = knowledgeListed.notes(); }
  if (opts.role === 'orchestrator' && notesOn && name === 'memory_verify') {
    throw fail('E_ROLE', 'memory_verify is not available in a notes run: dispute a note with memory_report (it holds the note for the archive review)', { tool: name, role: opts.role });
  }
  if (opts.role === 'orchestrator' && ORCHESTRATOR_RETIRED.includes(name)) {
    const instead = name === 'worker_wait' ? 'end your turn; a wake carries each result, death, exception and digest; status (with steps_since for plan steps) and task_list are the check'
      : name === 'memory_delete' ? 'nothing the orchestrator has deletes a memory row; in a notes run dispute a note with memory_report' : 'memory_search with order newest lists entries';
    throw fail('E_ROLE', `${name} is no longer offered to the orchestrator: ${instead}`, { tool: name, role: opts.role });
  }
  if (opts.role === 'worker' && WORKER_RETIRED.includes(name)) {
    throw fail('E_ROLE', `${name} is no longer offered to a worker: memory_search finds rows, memory_retrieve opens one by id`, { tool: name, role: opts.role });
  }
  if (!allows(opts.role, name, opts.workerId, { notes: notesOn })) {
    throw fail('E_ROLE', `${name} is not available in ${opts.role} role; it belongs to ${roleOf(name)}`, { tool: name, role: opts.role });
  }
  validateArgs(name, args, { notes: notesOn, role: opts.role });
  // ADR 0057 decision 1: a model's search answers the compact view unless it asks for debug or index; the Core API's default stays full.
  if (name === 'memory_search' && args && typeof args === 'object' && args.view === undefined) args = { ...args, view: 'compact' };
  // ADR 0053: one tool, two core methods; `action` is the tool's, never the core's.
  if (name === 'task_worktree') {
    const { action, ...rest } = args || {};
    const row = await callCore(action === 'remove' ? 'task.worktreeRemove' : 'task.worktreeCreate', rest);
    // The task's own base is null until this call; the reply names the base the tree was made from, not the stale null beside it.
    if (action !== 'remove' && row && row.base == null && row.worktree && row.worktree.base_sha) return { ...row, base: row.worktree.base_sha };
    return row;
  }
  if (name === 'memory_held_note' && args && (args.decision !== undefined || args.reason !== undefined)) return callCore('memory.heldDecide', args); // one tool: a decision writes, no decision reads
  if (name === 'worker_spawn') args = await spawnWorktree(args);
  if (route.via === 'core') {
    const row = require('./store-reply.cjs').explain(route.method, withDataNotice(route.method, await callCore(route.method, args)));
    // The one place the adapter adds to a row, and it is additive: every field of the core's
    // status.get row (api.md §4) passes through untouched. run.attach happens inside the adapter, so
    // its result reaches no tool of its own, and a reattach that declared workers dead would
    // otherwise be invisible to the session that caused it. Absent until the adapter has attached,
    // so its presence is itself the fact that an attach happened.
    // The same call adds, from a run manager that is already open (it never opens one), the per-worker facts (idle without a task, a prior row a relaunch overtook).
    if (name === 'status' && row && typeof row === 'object' && !Array.isArray(row)) {
      return require('./status-facts.cjs').add(ATTACH ? { ...row, attach: { reattached: ATTACH.reattached, workers_marked_dead: ATTACH.workers_marked_dead } } : row, runManager, opts.runId);
    }
    return row;
  }
  if (route.via === 'compose') return COMPOSE[route.method](args); // ADR 0058: a core write and the follow-up the prompt asked for
  if (route.via === 'git') { const G = require('./git-read.cjs'); return G.gitRead(args, { runWorktree: opts.worktree || null, taskWorktree: G.taskWorktreeVia(callCore) }); }
  if (route.via === 'run' && (name === 'worker_pause' || name === 'worker_resume')) return PAUSE_TOOLS[route.method](args); // pause-tools.cjs: the caller is this adapter's own CALLER
  if (route.via === 'run') {
    const r = await openRunManagerOnce();
    if (name === 'worker_stop') await PAUSE_TOOLS.guardStop(args.worker_id); // the orchestrator may not stop (and so free) a worker paused by anyone else
    if (typeof r[route.method] !== 'function') throw fail('E_INTERNAL', `the run manager exposes no method ${route.method}`, { method: route.method });
    // ADR 0048: a restart must answer inside MCP_TOOL_TIMEOUT (120 s); it may spend 100 s, then returns early (manager.restart).
    if (name === 'worker_restart') return r[route.method]({ ...args, mcp_budget_ms: RESTART_MCP_BUDGET_MS });
    if (name === 'worker_stop') return r.stop({ ...args, by: 'orchestrator' }); // the stopper is the tool, never an argument
    return r[route.method](args);
  }
  throw fail('E_INTERNAL', `tool ${name} has no route`, { tool: name });
}

// ---------------------------------------------------------------- result envelope (ADR 0010 §6)

const { okResult, errResult } = require('./envelope.cjs');

// ---------------------------------------------------------------- request loop

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    // Answered without opening the store: the client blocks here and the data dir must stay untouched.
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    });
  }
  // build step 6d: the substrate's own cancellation for an in-flight permit call, ahead of the
  // generic notifications/* passthrough below.
  if (method === 'notifications/cancelled' && permit) {
    const requestId = params && params.requestId;
    await permit.cancel(requestId);
    return undefined;
  }
  if (method === 'notifications/initialized') { ownCreatedNow(); return undefined; }
  if (typeof method === 'string' && method.startsWith('notifications/')) return undefined;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    await knowledgeListed(); // the one read of the run row; the notes lever comes from it
    const list = toolsFor(opts.role, { workerId: opts.workerId, notes: opts.role === 'worker' ? opts.notes : knowledgeListed.notes(), queries: knowledgeListed.queries(), permissions: !!opts.permissionPrompt }).concat(opts.permit ? [PERMIT_TOOL] : []);
    return send({ jsonrpc: '2.0', id, result: { tools: list } });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    if (name === 'permit') {
      if (!permit) return send({ jsonrpc: '2.0', id, result: errResult(fail('E_ARGS', 'this adapter was not launched with --permit')) });
      // The permit's own answer is the measured shape, written as is, never through okResult. A null
      // answer means the call was cancelled; nothing is sent for it.
      const result = await permit.call(args, id);
      if (result === null) return undefined;
      return send({ jsonrpc: '2.0', id, result });
    }
    try {
      const row = await require('./call-budget.cjs').withinBudget(name, args, (async () => opts.role === 'orchestrator' && require('./views.cjs').isViewed(name) ? await require('./views.cjs').viewed(name, args, (a) => callTool(name, a), { call: callCore, dataDir: opts.dataDir, runId: opts.runId }) : opts.role === 'worker' && name === 'task_list' ? await require('./views-worker.cjs').call(args, (a) => callTool(name, a), { me: opts.workerId, runId: opts.runId }) : (opts.role === 'worker' && name === 'lease_release' ? require('./views.cjs').leaseRelease(await callTool(name, args), args) : await callTool(name, args)))(), process.env, opts.role === 'orchestrator' ? require('./call-hooks.cjs').callHooks(callCore) : null); // ADR 0058 amendment 3: compact unless view debug; a worker's lease_release answer is compact too // call-budget.cjs: integrate and task_evaluate answer before the client's tool timeout
      return send({ jsonrpc: '2.0', id, result: okResult(row) });
    } catch (e) {
      return send({ jsonrpc: '2.0', id, result: errResult(e) });
    }
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  return undefined;
}

// BELAY_KEEPALIVE_TICK_MS (a positive integer) overrides the 60 s tick of the lease keepalive; a test hook (ADR 0026).
const keepalive = opts.role !== 'worker' ? null : require('./lease-keepalive.cjs').createKeepalive({
  call: (m, a) => callCore(m, a, 'keepalive'), workerId: opts.workerId, log: wlog, tickMs: Number(process.env.BELAY_KEEPALIVE_TICK_MS) });
let buf = '';
const stdinDecoder = new StringDecoder('utf8'); // a multi-byte character can be split across two chunks
wlog('##', `start role=${opts.role} run=${opts.runId} worker=${opts.workerId || '-'} data=${opts.dataDir}`);

// ADR 0045 decision 2: with --bind the adapter claims its identity BEFORE it reads a byte of MCP, so `initialize` is answered only by a
// bound adapter. The bind pipe's answer must agree with argv; anything else (no listener, a second claim, a different identity) ends this
// process before the session sees a server, which Claude Code reports as belay not connected, and the launch is refused.
function startServing() {
  if (keepalive) keepalive.start();
  process.stdin.on('data', (d) => {
    buf += stdinDecoder.write(d);
    let i;
    // Each request is handled as its own promise and never awaited here, so a worker_spawn that takes
    // seconds cannot stop the loop from answering status (ADR 0010 consequences).
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      wlog('<<', line);
      let m;
      try { m = JSON.parse(line); } catch { wlog('!!', 'unparseable line'); continue; }
      handle(m).catch((e) => process.stderr.write(`belay-mcp: handler error: ${e && e.message}\n`));
    }
  });
}

if (!opts.bind) startServing();
else {
  require('../core/bind.cjs').claimBind(opts.bind).then((b) => {
    const c = b.caller || {};
    if (!require('../core/bind.cjs').identityMatchesArgv(c, opts)) {
      throw Object.assign(new Error(`the bind names ${JSON.stringify(c)}, which is not this adapter's argv identity`), { code: 'E_BIND' });
    }
    BIND_KEY = b.key;
    wlog('##', `bound bind_id=${b.bind_id}`);
    startServing();
  }).catch((e) => {
    wlog('!!', `bind failed: ${e && e.message}`);
    process.stderr.write(`belay-mcp: ${e && e.code ? e.code + ': ' : ''}${e && e.message}\n`);
    wlog.flushSync();
    process.exit(3);
  });
}

let closing = false;
const RESTART_MCP_BUDGET_MS = 100000;

async function shutdown() {
  if (closing) return;
  closing = true;
  wlog('##', 'stdin end');
  if (keepalive) keepalive.stop();
  let failed = false;
  try {
    // A run manager still being created is about to own worker processes, so it is waited for rather
    // than skipped: taking the core-only branch here would exit while a spawn produces a worker
    // nobody will ever stop.
    if (runPromise && !runManager) {
      try { await runPromise; } catch { /* creation failed; there is nothing to stop */ }
    }
    if (runManager) {
      // From here no worker is started (shutdown-gate.cjs): set before the control closes, because that close waits on calls in flight while the pipe
      // still takes new ones, and the plan executor runs until the manager's own shutdown. The manager's shutdown sets it too, so a failure here is no reason to skip it.
      try { runManager.refuseStarts(); wlog('##', 'worker starts refused'); } catch (e) { wlog('##', `refuseStarts failed: ${e && e.message}`); }
      // build step 6c: the control closes first, so no worker.stop/restart/message verb can land
      // during teardown once the graceful stop of every worker below has begun.
      if (workerControl) {
        try { await workerControl.close(); } catch { /* best effort */ }
        workerControl = null;
      }
      // Graceful stop of every worker, then core.shutdownOwner(). Never a signal.
      const res = await runManager.shutdown({});
      const line = require('../run/close-line.cjs').closeLine(res); // what was stopped, what the final sweep ended, any cut-off verdict drain, the temp folders
      wlog('##', line);
      process.stderr.write(`belay-mcp: ${line}\n`);
    } else if (core) {
      if (typeof core.isOwner === 'function' && core.isOwner()) await core.shutdownOwner();
      await core.close();
    }
  } catch (e) {
    // A parent that could not stop its workers has not succeeded, and must not say it did.
    process.stderr.write(`belay-mcp: shutdown error: ${e && e.message}\n`);
    failed = true;
  }
  await wlog.drain(); // the append in flight must land before the process goes (src/mcp/log-writer.cjs)
  process.exit(failed ? 1 : 0);
}

process.stdin.on('end', () => { shutdown(); });
process.stdin.on('close', () => { shutdown(); });
process.on('exit', (c) => { wlog('##', `exit ${c}`); wlog.flushSync(); });
