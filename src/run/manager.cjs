'use strict';
// RunManager: the orchestrator adapter's half of the surface (contract §5), parent process of every
// worker (invariant 1). Per-worker mechanics live in worker.cjs; this file is the methods and policy.

const fs = require('node:fs');
const path = require('node:path');

const L = require('./launch.cjs');
const { createParser } = require('./parsers.cjs');
const P = require('./process.cjs');
const PI = require('./pid-identity.cjs'); // ADR 0039
const W = require('./worker.cjs');
const { createDoStop } = require('./do-stop.cjs'); // the stop sequence of one worker
const { createMessage } = require('./message.cjs'); // worker_message: stdin for Claude Code, a resume process for Codex
const { verifyReady } = require('./ready.cjs');
const { rotateWireLog } = require('./wire-log.cjs');
const S = require('./surface.cjs'); // ADR 0024, S2 fix round F4: the surface fields spawn/restart/resume return
const I = require('./instructions.cjs'); // ADR 0024 amendment 1: the spawn-time CLAUDE.md copy
const { fail } = require('./errors.cjs');
const { freshWorkerId, checkWorkerId, checkIdFree, validateSpawnArgs, checkMemoryQueries, discardUnstarted } = require('./spawn-args.cjs');
const CS = require('./codex-surface.cjs'); // what belay sets on a Codex launch
const AD = require('./agent-defaults.cjs'); // the config's per-agent-type model and effort defaults
const PA = require('./pass-argv.cjs'); // worker_surface "pass": the user's own setup for a builder worker
const MP = require('./memory-preface.cjs'); // ADR 0042: the first-message preface and the memory hooks
const GD = require('./launch-guard.cjs'); const NR = require('./note-review.cjs'); // GD: the launch refusals // the notes' review (the reviewer's brief, the short review job)
// build step 6c: `wait`, `decideBranch`, `restartFirstText` and the resume-window constants moved
// verbatim into their own files (the 500-line rule); re-exported under the same names below.
const { createWait } = require('./wait.cjs');
const { decideBranch, restartFirstText, holdForLaunch, leaseField, leaseNote, lostNote, CLAUDE_RESUME_WINDOW_MS, CODEX_RESUME_WINDOW_MS } = require('./restart.cjs');
// build step 6e-4: pause and resume (the park design, ADR 0023 amendment 2), and the one per-worker
// operation slot pause, resume, restart and stop all share.
const { createPause, INTERRUPT_TIMEOUT_MS, EXIT_TIMEOUT_MS } = require('./pause.cjs');
const LC = require('./lifecycle.cjs'); const WT = require('./worker-temp.cjs'); // WT: ADR 0084 amendment 1, a worker's own temp folder
// build step 6i-2 design item 3 (R4): writeRow moved verbatim here to keep this file under its own
// 500-line budget once the closed-flag fix (shutdownFlags below) landed.
const { createWriteRow } = require('./write-row.cjs');
const { createStartFail } = require('./start-fail.cjs');
const SM = require('./spawn-move.cjs');
const CT = require('./coder-tree.cjs'); // the folder a pass worker is started in: its task's tree
const LSET = require('./lease-set.cjs'); const HM = require('./home.cjs'); // the unreleased leases a worker holds; the home folder a Claude Code worker starts in (ADR 0089 piece 1)
// A park's own worst case, the longest one started during a restart's first turn takes to settle (`restart`).
const PARK_SETTLE_WAIT_MS = INTERRUPT_TIMEOUT_MS + EXIT_TIMEOUT_MS;
const LIST = require('./list.cjs');
const { EARLY, createBudget } = require('./restart-budget.cjs');
const LG = require('./launch-gate.cjs'); const RG = require('./relaunch-guard.cjs'); // ADR 0026 amendment 2: a death during a relaunch keeps its lease
const { waitTurnOrLanded } = require('./turn-wait.cjs'); // a turn that ended before the wait began is answered

const { POLL_MS } = require('./exit-hold.cjs');
const RR = require('./relaunch-refused.cjs'); const AL = require('./argv-limit.cjs'); const LS = require('./launch-spec.cjs'); const now = () => Date.now(); // AL: the Windows command-line limit, and a spawn that throws

// `memoryLevers`: the run's levers when the caller holds the run row (ADR 0041); `worktree`: the run's (ADR 0043).
function createRunManager({ core, dataDir, runId, paths = {}, memoryLevers = null, worktree = null, agentDefaults = null, stopIdleOnDone = false, permissionPrompt = false, silentAfterMs = null, allowCommitAttribution = false }) {
  if (!core) fail('E_ARGS', 'createRunManager needs a core');
  if (!dataDir) fail('E_ARGS', 'createRunManager needs a dataDir');
  if (!runId) fail('E_ARGS', 'createRunManager needs a runId');

  // `paths` is optional and unknown keys are ignored (contract §1); `mcpBinary` defaults to
  // src/mcp/belay-mcp.cjs, the rest to the host binaries, all overridable so tests can substitute fakes.
  const root = L.fwd(path.resolve(dataDir));
  const exeFor = (s) => (s === 'codex' ? paths.codexExe || L.codexExe() : paths.claudeExe || L.claudeExe());
  const mcpSource = paths.mcpBinary || paths.mcpServer || null;
  const mcpPath = mcpSource ? L.fwd(path.resolve(mcpSource)) : L.mcpServerPath();
  const settingsSource = paths.userSettings || null; // null: the user's own (launch.cjs userSettingsPath)

  const workers = new Map();
  const pendingIds = new Set(); // ids reserved by a spawn still asking its task (ADR 0030)
  const adopting = new Map(); // forWorker's adopt (below) coalesces per id: concurrent callers share one `w`
  let poll = null;
  // build step 6i-2 design item 3 (R4): flipped by shutdown() once every worker has been asked to stop
  // (lifecycle.cjs), so a write still queued behind it (the exit-code fill-in a late channel queues,
  // exit.cjs) elects no store owner in this process — write-row.cjs checks it first, before core.
  const shutdownFlags = { begun: false, closed: false, ownerGone: false, paired: new Set() }; // begun: set at shutdown's entry, from then no process is started (shutdown-gate.cjs)

  // 6i-2 fix round (item 3, should-fix): `shutdownFlags` carried on ctx itself, so worker.cjs's onTurnEnd
  // (through turn-record.cjs) can gate its own checkpoint/memory write on it exactly as writeRow does.
  const ctx = { core, runId, dataDir: root, adapterPid: paths.adapterPid || process.pid, writeRow: null, shutdownFlags, memoryLevers, worktree, stopIdleOnDone: stopIdleOnDone === true, permissionPrompt: permissionPrompt === true, allowCommitAttribution: allowCommitAttribution === true,silentAfterMs, awake: require('./awake-clock.cjs').createAwakeClock() }; // silentAfterMs: a test's own threshold, else the run row's lever (silent-worker.cjs); stopIdleOnDone: ADR 0058; permissionPrompt: the run lever, the default of a Claude Code spawn's permission_prompt
  const writeRow = createWriteRow(ctx, shutdownFlags);
  ctx.writeRow = writeRow;
  const doStop = createDoStop({ ctx, writeRow });

  function get(workerId) {
    const w = workers.get(workerId);
    if (!w) fail('E_NOT_FOUND', 'no worker with that id in this run manager', { worker_id: workerId });
    return w;
  }

  const { failNoReady, abortStart, guarded } = createStartFail({ core, writeRow }); // contract §5; ADR 0045 decision 2: every failed start settles its launch

  const awaitSettled = (w) => W.awaitSettled(w); // a Codex turn that exited 0 is `idle` only once its held exit lands (worker-waits.cjs)
  function startPoll() {
    if (poll) return;
    poll = setInterval(() => {
      ctx.awake.tick(); // a gap far beyond POLL_MS is the host sleeping: the silent check counts awake time (awake-clock.cjs); the pid check below still runs
      for (const w of workers.values()) {
        // The exit event has not fired but the pid is gone: settle it on this poll (contract §5; 6i item 7b/C11).
        if (w.child && ['starting', 'running', 'stopping'].includes(w.state) && w.pid && !P.pidAlive(w.pid) && !W.holdForExitEvent(w)) {
          W.settle(w, w.exitCode, w.exitSignal, 'pid-poll', ctx); // after its bounded hold for the exit code
        }
        require('./late-handback.cjs').check(w, ctx); require('./silent-worker.cjs').check(w, ctx); // ADR 0026 amendment 2: a dead worker's hand-back is still evaluated; ADR 0074 amendment 17: a silent worker is marked on its row
        require('./background.cjs').syncRow(w, ctx); // the row's bg_running fact follows the worker's background command and lease
      }
    }, POLL_MS);
    if (poll.unref) poll.unref();
  }

  // ------------------------------------------------------------------ launch

  function writeFilesFor(w) {
    // ADR 0047: one decision per worker, taken here with the adapter's argv and kept on the record, so the contract text
    // is only ever sent to an adapter that was launched with --notes (a levers read that failed means off, and is recorded).
    w.notesOn = !!(ctx.memoryLevers && ctx.memoryLevers.notes) && !NR.isJob(w.id); // a review job gets no notes contract
    const adapterLog = L.wireLogPath(w.dir); // every worker adapter logs here (build 12 A1)
    const allowSubagents = !!(agentDefaults && agentDefaults.allowSubagents === true); // workers.allow_subagents: lifts the denied list and the shell-session guard
    const pass = PA.launchOptions({ mode: w.surfaceMode, user: w.surfaceUser, effort: w.effort, instructionExcludes: (hygiene, user) => CT.excludes(w, hygiene, user), allowSubagents, typeDenied: require('./deny-tools.cjs').forType(agentDefaults, w.agentType), dataDir: root, runId, exclude: require('./exclusions.cjs').forType(agentDefaults, w.agentType), connectors: w.surfaceMode === 'pass' ? require('./connectors.cjs').forLaunch({ defaults: agentDefaults, type: w.agentType, narrowing: w.passConnectors }) : null }); // null for a locked worker; the user's exclusions and connectors follow the worker's current type
    w.connectors = pass ? pass.connectors : null; w.deniedTools = pass ? pass.denied : []; w.typeDenied = pass ? pass.typeDenied : []; w.passSources = pass ? pass.settingSources : null; w.passUser = pass ? pass.user.labels : []; w.deniedServers = pass ? pass.user.servers : []; // the argv, the start check and the surface record read these
    const { mcpJsonPath, settingsPath, plugins } = L.writeWorkerFiles({
      pass, allowSessions: allowSubagents,
      dir: w.dir, workerId: w.id, runId, dataDir: root, mcpPath, settingsPath: settingsSource, logPath: adapterLog,
      permit: w.permissionPrompt, permitWaitMs: w.permitWaitMs, cwd: w.worktree, extraDirs: HM.hygieneDirs(w), // ADR 0024; ADR 0089 piece 1: a home-folder worker's trees
      notes: w.notesOn, allowAttribution: ctx.allowCommitAttribution, // ADR 0047; the run lever allow_commit_attribution
    });
    // ADR 0007 §6 hygiene never degrades quietly: an unreadable/unparseable user settings file would
    // disable nothing, so the launch fails instead (a file that just does not exist is not a failure).
    if (plugins.unreadable && !pass) fail('E_ARGS', plugins.error, { settings_path: plugins.path, worker_id: w.id });
    w.plugins = plugins; w.userSettingsFile = settingsSource; // the surface record reads its names
    w.mcpJsonPath = mcpJsonPath;
    w.workerSettingsPath = settingsPath; w.settingsFingerprint = GD.fingerprint(settingsPath); // the bytes this manager wrote; launch() refuses a file that no longer matches
    // Codex's ADR 0001 §8 ready check reads the wire log (WR-5); a Claude Code adapter logs there too
    // (ADR 0026 §3's keepalive lines) but its ready check does not.
    w.adapterLogPath = adapterLog;
    w.adapterArgs = L.workerAdapterArgs({
      workerId: w.id, runId, dataDir: root, mcpPath, logPath: w.adapterLogPath, notes: w.notesOn,
    });
  }
  const launch = (w, o) => require('./bind-launch.cjs').launchBound({ core, runId, root, mcpPath, writeRow, shutdownFlags, prepare: (x) => CT.prepare(x, { defaults: agentDefaults, core, runId, dataDir: root, project: worktree, writeFilesFor }) }, w, () => launchNow(w, o)); // ADR 0045: one launch of a worker at a time, its bind opened first; before the bind, the mode and the folder follow the worker's current type and task (coder-tree.cjs)
  async function launchNow(w, { resume = null, prompt = null, path = 'spawn' } = {}) { // `path` ('spawn', 'message', 'restart') shapes the advice of an oversized-line refusal
    require('./researcher-watch.cjs').begin(w, ctx);
    try { GD.checkLaunch(w); } catch (e) { await GD.refuseLaunch(ctx, w, e, () => PI.pidLive(w)); } // sync and first (Codex's check-then-spawn stays one tick); only a refusal awaits
    const spec = LS.buildChecked(w, exeFor, { resume, prompt }, (sp) => AL.checkCommandLine(sp.exe, sp.args, { workerId: w.id, path })); // before any state change: an oversized line is refused, not thrown by spawn; a Codex prompt that does not fit goes on stdin
    w.argvHash = L.writeArgvJson(w.dir, spec);
    w.settled = false; w.pidGoneAt = null; w.pidGonePid = null; w.settleWaitedMs = 0; // the exit-event hold is per launch
    w.exitUndecided = false; w.settledState = null; // the last process's end; a restatement of this one's row must never carry it
    w.exitedAt = null;
    w.turnEnded = false; w.turnError = null; // a new process has no failed turn: its first row must not carry the last one's (turn-error.cjs)
    w.readyAt = null; w.stderrLaunch = ''; require('./cost-carry.cjs').arm(w, root); // this launch's own stderr; its first cost report decides whether the session total carried (cost-carry.cjs)
    w.parkRequested = null; w.paused = null; w.staleSince = null; w.bgTasks = new Map(); w.controlWaiters.clear(); w.pendingTurnEnd = null; // 6e-4/6e-6: fresh
    // The adapter log is shared across a worker's launches: rotate it if large (review B1), then remember
    // where it ended, so a previous process's tools/list never passes this one's ready check.
    if (w.adapterLogPath) rotateWireLog(w.adapterLogPath);
    w.adapterLogBytes = w.adapterLogPath ? (fs.statSync(w.adapterLogPath, { throwIfNoEntry: false }) || { size: 0 }).size : 0;
    w.parser = createParser(w.substrate);
    const child = AL.guardSpawn(w.id, () => P.spawnWorker({
      // ADR 0016: `cwd` goes to `buildEnv` too, so `PWD` agrees with the real working directory. 6d:
      // MCP_TOOL_TIMEOUT is set only with permission_prompt, always outside permit_wait_ms's own bound.
      exe: spec.exe, args: spec.args, cwd: spec.cwd,
      env: L.buildEnv(process.env, {
        substrate: w.substrate, cwd: spec.cwd, workerId: w.id, tempDir: WT.make(runId, w.id, { dataDir: root }), connectorsOff: w.surfaceMode === 'pass' && !(w.connectors && w.connectors.allowed.length), connectorsOn: !!(w.connectors && w.connectors.allowed.length),
        mcpToolTimeoutMs: w.permissionPrompt ? w.permitWaitMs + 60000 : null,
      }),
      stdin: w.substrate === 'claude-code' ? 'pipe' : 'ignore', input: spec.stdinText, // a Codex prompt on stdin is written and closed by spawnWorker
    }));
    w.launches += 1;
    w.launchedAt = now();
    try { W.attach(w, child, ctx); }
    catch (e) { if (e && e.teardown) await e.teardown; throw e; } // a register refusal ends the child and its helpers: the error waits for that
    startPoll();
    return spec;
  }

  function sendStdin(w, text) {
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
    w.child.stdin.write(line);
    w.parser.noteStdinWrite();
    return Buffer.byteLength(text, 'utf8');
  }

  // Send the opening message for a launch. Claude Code takes it on stdin; Codex already has it in
  // argv, but the turn is still one the harness asked for, so the parser is told either way.
  function openWith(w, text) {
    if (w.substrate === 'claude-code') sendStdin(w, text);
    else w.parser.noteStdinWrite();
  }

  const RT = (w, v, o) => require('./connector-retry.cjs').retry(w, v, { abortStart, launch, writeRow, openWith, waitReady: (x, ms) => W.waitReady(x, ms), verifyReady, ...o }); // a start refused only for a connector outside the allowed set is made once more (connector-retry.cjs)

  // ---------------------------------------------------------------- methods

  const spawn = (opts) => { const h = {}; return LG.tracked(h, (a) => PZ.pause(a), (hold) => spawnBody(opts, hold)).catch(async (e) => { await SM.explain(h.w, e, ctx); throw e; }).finally(() => SM.release(h.w)); }; // the task's place in the lease-move queue is given back when the start ends, however it ends (spawn-move.cjs); // a stop or a run pause that overtakes the launch is answered there (launch-gate.cjs)
  async function spawnBody(opts, hold) {
    const {
      substrate, worktree, prompt, task_id = null, model: modelArg = null, allowed_tools = null,
      permission_mode = null, startup_timeout_ms = 60000, worker_id = null, sandbox = null,
      permission_prompt: permissionArg, permit_wait_ms = 600000, effort: effortArg = null, tools = null, agent_type = null, max_budget_usd = null, memory_queries = null, connectors: connectorsArg = null, assignCore = null, // assignCore: a policy step's stamped core view for the task assignment (policy-steps-run.cjs spawnFor), never a tool argument
    } = opts || {};
    const permission_prompt = permissionArg !== undefined ? permissionArg : (ctx.permissionPrompt === true && substrate === 'claude-code'); // the run lever is the default; an explicit spawn argument wins
    require('./shutdown-gate.cjs').refuse(shutdownFlags, 'spawn', { worker_id }); // a refusal has no effect: nothing below has run
    checkWorkerId(worker_id); // before anything else: the id is a path component
    await require('./paused-gate.cjs').refuseSpawnIfPaused(ctx.core, ctx.runId); // a paused run starts no new work, whatever paused it
    // ADR 0054 decision 4: the agent type's tool list, narrowed by allowed_tools, is the surface (`--tools`); an explicit harness
    // `tools` wins. Checked first: a refusal writes nothing. A Codex worker takes only the six (it has no list to narrow).
    if (agent_type !== null && !AD.WORKER_TYPES.includes(agent_type)) fail('E_ARGS', `spawn agent_type must be one of ${AD.WORKER_TYPES.join(', ')}`, { agent_type });
    const { mode, user, tools: spawnTools, allowedTools, passTools, passConnectors } = await require('./deny-tools.cjs').spawnSurface(agentDefaults, { substrate, agent_type, allowed_tools, tools, defaultAllowed: L.DEFAULT_ALLOWED_TOOLS, id: worker_id, connectors: connectorsArg, readsTree: () => require('./trusted-instructions.cjs').readsReviewedTree({ core, agentType: agent_type, taskId: task_id }) }); // the mode first: pass mode has a deny list and a narrowing, not the type's ceiling (deny-tools.cjs)
    let model = modelArg; let effort = effortArg;
    let agent = null;
    if (agent_type !== null) {
      // The configured default fills only what the caller left out; an explicit model or effort always wins.
      agent = AD.forWorker(agentDefaults, { agent_type, model: modelArg, effort: effortArg, substrate });
      model = agent.model.value;
      effort = agent.effort.value;
    } else if (effort === null && substrate === 'claude-code') effort = AD.DEFAULT_EFFORT; // no type: belay states the level here too
    validateSpawnArgs({ substrate, worktree, prompt, task_id, permission_prompt, permit_wait_ms, effort, worker_id, permission_mode });
    const codexSurface = CS.forSpawn(substrate, effort, agent); // a Codex worker: what belay set and what it left to the user's config
    const indexQueries = checkMemoryQueries(memory_queries);
    const id = worker_id || await freshWorkerId(core, root, agent_type, (k) => [...workers.keys(), ...pendingIds].some((x) => x.toLowerCase() === k)); // readable and unique in the store; its directory is made by the choice, so it is this spawn's own
    if ([...workers.keys(), ...pendingIds].some((k) => k.toLowerCase() === id.toLowerCase())) fail('E_ARGS', 'a worker with that id already exists in this run (ids compare without case: NTFS gives W1 and w1 one directory). Choose another id: an id is used once per run, even by a spawn that failed', { worker_id: id });
    // ADR 0030 decision 4: ask the core whether the task can be assigned before anything is written, so a
    // refusal leaves no directory, no row, and the id free. Later refusals still take the write-dead path.
    // The id is reserved synchronously: the await below must not let a second spawn with it pass the check above.
    pendingIds.add(id);
    let w, hp = null; const dirExisted = worker_id ? fs.existsSync(L.workerDir(root, id)) : false; // a directory this spawn creates is its own to remove if it fails before any row exists
    let made = !worker_id; // the empty directory this spawn made to hold its id (a generated id's, or a named fresh id's): removed again if the spawn fails before a row exists
    try {
      if (worker_id) made = await checkIdFree(core, root, id, runId); // inside the reservation, so two spawns of one id cannot both pass
      hp = await HM.admit({ manager, ctx, core, dataDir: root, workerId: id, substrate, taskId: task_id, worktree, fwd: L.fwd, fail }); // a Claude Code worker with a task in its own tree starts in a home folder and the tree is taken by its lease (null: it starts in the folder it was given); a holder with no channel from here is refused before any write
      w = W.newWorkerRecord({
        id, substrate, worktree: hp ? hp.home : worktree, gitDir: hp ? hp.tree : null, dataDir: root, taskId: task_id, model,
        allowedTools, permissionMode: permission_mode, sandbox,
        permissionPrompt: permission_prompt, permitWaitMs: permit_wait_ms, effort, tools: spawnTools, maxBudgetUsd: max_budget_usd, agentType: agent_type,
      });
      w.assignCore = assignCore; w.passTools = passTools; w.passConnectors = passConnectors; w.indexQueries = indexQueries; w.toolsBy = allowed_tools != null ? 'spawn' : 'type'; // indexQueries: the orchestrator's situation lines for this worker's memory index (memory.embedQuery extra_texts); toolsBy: what narrowed w.tools, the spawn's allowed_tools or else the agent type's list (task-body.cjs toolsLine)
      if (hp) HM.make(w, hp); // the folder, and what it is given, before any file of the worker is written
      workers.set(id, w); w.launching = true; hold.w = w; // launching: until the spawn returns or fails, a run pause is held for it (launch-gate.cjs)
    } catch (e) { if (made) { try { fs.rmSync(L.workerDir(root, id), { recursive: true, force: true }); } catch { /* the original error is the one to report */ } } throw e; // a refusal writes nothing (ADR 0030): not even the id's directory
    } finally { pendingIds.delete(id); }
    try { await MP.spawnLevers(ctx, w); } catch (e) { await discardUnstarted(workers, w, dirExisted); throw e; } // ADR 0047: the levers are known before the files are written; with the first-message index off the row keeps no situation lines
    w.surfaceMode = mode; w.surfaceUser = user; // pass or locked, and the sources, as of this spawn (decided with the tools, above); every launch recomputes them
    try { writeFilesFor(w); } catch (e) { await discardUnstarted(workers, w, dirExisted); throw e; } // no row, nothing launched: leave no record and no directory, so a corrected retry with the same id is free
    const scratch = agent_type === 'reviewer' ? require('./review-scratch.cjs').ensure(root, id, runId) : null; // ADR 0054 amendment 1: outside every worktree
    w.scratchDir = scratch; // a Codex launch adds it as a writable root
    if (substrate === 'codex' && await require('./trusted-instructions.cjs').readsReviewedTree({ core, agentType: agent_type, taskId: task_id })) { w.noProjectDoc = true; try { fs.writeFileSync(path.join(w.dir, 'no-project-doc'), '1'); } catch { /* the launch below still carries the flag; a relaunch of a non-reviewer type would not */ } } // a Codex worker that reads a coder's tree takes no AGENTS.md from it; the marker file carries that across a relaunch
    if (substrate === 'claude-code') {
      w.instructions = CT.loadsOwn(w) ? CT.NO_COPY : await require('./trusted-instructions.cjs').snapshotFor({ core, worktree: hp ? hp.tree : w.worktree, dir: w.dir, agentType: agent_type, taskId: task_id, dataDir: root, runId }); // spawn only; the run's frozen project files when there are any, else the tree's copy, and for a reviewer the commit's, never its working copy; none for a pass worker that loads its own files
    } w.instructionsTrusted = !!w.surfaceUser; // a reviewer's or a review task's copy

    // The worker row comes first, with no pid yet: `task.assign` refuses a worker with no row, and the
    // resume line needs the lease it creates. Only `running` is pid-checked, so this is legitimate.
    LG.abortIfStopped(w); let t0 = now(); // a stop that overtook the awaits above has written `stopped`: nothing is written over it
    await writeRow(w, 'starting');
    let first;
    try {
      first = NR.isJob(w.id) ? prompt : (await MP.preface(w, ctx, prompt)) + require('./task-body.cjs').body(w.taskSpec, prompt) + require('./task-body.cjs').PROCESS_LINE + require('./task-body.cjs').toolsLine(w) + (scratch ? require('./review-scratch.cjs').firstLine(scratch) : '') + require('./review-scratch.cjs').treeLine(w.review) + (w.treeSentence || '') + (w.handbackRule || '') + (await MP.contractTail(ctx, w)) + (await NR.reviewTail(ctx, w)); await LG.refuseIfPaused(ctx.core, ctx.runId, w); // the resume line, then the memory index, against the `starting` row (ADR 0007 §2, 0042 §2); then the paused gate once more, and the pause held for this launch: refused here (the catch drops the worker); a pause after this is parked at ready
      await SM.recheck(w, ctx); // the lease granted at the assignment is still the task's, checked again just before the launch (spawn-move.cjs)
    } catch (e) {
      // The task refused the assignment (an open dependency, ADR 0013 §1; the operator's lease; no such
      // task). Nothing has launched, so the `starting` row is written `dead` before the refusal is handed
      // back unchanged (already names what would clear it, so it is not translated into E_NO_READY).
      w.launchFailed = true;
      if (!(w.stopRequested && w.state === 'stopped')) await writeRow(w, 'dead'); // a row a stop made terminal stays
      if (e && e.code === 'E_PAUSED' && !(e.detail && e.detail.cause === 'embedder_failure')) {
        // The run paused between the spawn gate and the assignment (ADR 0066 gap). The refusal is the gate's own, so it must not leave
        // the worker standing: drop it and its directory as an unstarted spawn does. The `starting` row is already in the store (an
        // append-only table), so it stays, written dead, and the message says so: the id is used. The embedder-failure E_PAUSED (also
        // from the preface) already names the row and what to do, and keeps its worker record, so it is left as it is.
        await discardUnstarted(workers, w, dirExisted);
        e.message = `${e.message}. worker ${w.id} was not launched; its starting row was written dead, so spawn the task again with a NEW worker id`;
        e.detail = { ...(e.detail || {}), worker_id: w.id, launched: false };
      }
      throw e;
    }
    // The index's embedding is the harness's wait, not the worker's: it counts neither toward the startup window nor in ready_ms (see index_injected).
    t0 += w.indexEmbedMs || 0;
    w.firstMessage = first; LG.abortIfStopped(w); // the last check before the launch, in the tick it starts: a stop after it finds the process

    await launch(w, substrate === 'claude-code' ? {} : { prompt: first });
    return guarded(w, async () => {
      await writeRow(w, 'starting'); await LG.holdIfPaused(ctx.core, ctx.runId, w); // the pid row is listable now: a run pause that listed nothing before it is held here
      await SM.recheck(w, ctx); // and again in the step before the first message is written: a grant that moved ends the start (the guard kills the process and writes the row dead)
      openWith(w, first); SM.release(w); // the first message is written: the next move of the task may run

      const ready = await W.waitReady(w, startup_timeout_ms);
      if (!ready) {
        await failNoReady(w, 'the worker produced no ready event inside the startup window', { startup_timeout_ms });
      }
      const v = await RT(w, await verifyReady(w, ready, t0 + startup_timeout_ms), { opts: {}, text: first, ms: startup_timeout_ms, begin: async () => { await writeRow(w, 'starting'); await LG.holdIfPaused(ctx.core, ctx.runId, w); } });
      if (!v.ok) await failNoReady(w, v.reason, { startup_timeout_ms, session_id: w.sessionId });
      w.readyEvidence = v.evidence;
      const init = W.noteInit(w, v.ready || ready); // ADR 0021 decisions 3 and 4

      const ready_ms = now() - t0;
      // `running` is a claim about a process, and a worker can die before this line. writeRow returns null
      // when the pid was gone or the core refused E_WORKER_NOT_LIVE; either way the row is `dead` and the
      // caller is owed E_NO_READY, never a `running` row the store never took.
      const written = await writeRow(w, 'running');
      if (!written) {
        await awaitSettled(w);
        // One exception: a Codex turn can finish before this line; a settled `idle` worker did start, so
        // the row to return is the store's own (`worker.get`'s pid_alive/last_event_age_ms dropped here).
        if (w.state === 'idle') {
          const { pid_alive, last_event_age_ms, ...row } = await core.worker.get({ worker_id: id });
          return { ...row, ready_ms, permission_mode_degraded: init.permission_mode_degraded, surface: S.surfaceFields(w.readyEvidence), instructions: I.instructionsFields(w.instructions), ...(agent ? { agent } : {}), ...(codexSurface ? { codex_surface: codexSurface } : {}), ...(scratch ? { scratch } : {}), ...(w.review ? { review: w.review } : {}), ...(w.grantedLease ? { lease_id: w.grantedLease } : {}) };
        }
        await failNoReady(w, `the worker reached ready but its pid ${w.pid} was no longer alive when the running row would have been written`, { ready_ms });
      }
      return { ...written, ready_ms, permission_mode_degraded: init.permission_mode_degraded, surface: S.surfaceFields(w.readyEvidence), instructions: I.instructionsFields(w.instructions), ...(agent ? { agent } : {}), ...(codexSurface ? { codex_surface: codexSurface } : {}), ...(scratch ? { scratch } : {}), ...(w.review ? { review: w.review } : {}), ...(w.grantedLease ? { lease_id: w.grantedLease } : {}) }; // scratch: a reviewer's folder (ADR 0054 amendment 1); agent: the model and effort used, each with its source
    });
  }

  // ADR 0023 amendment 2 decision 3: stop always wins, waiting out a pause, resume or restart in flight.
  // 6e-5/6e-6 (pause.cjs `clearParkForStop`): a stale park record is caught before any write, never overwritten.
  async function stop({ worker_id, mode = 'graceful', timeout_ms = 10000, guard = null, by = null, unless = null }) {
    const w = await forWorker(worker_id); return require('./cut-checks.cjs').withCut(await LC.runOp(w, guard ? 'idle-stop' : 'stop', async () => {
      if (unless) await unless(); /* a caller's own refusal, decided inside the op (policy retire: a live lease) */ if (guard && await guard()) return null; // stop_idle_on_done re-decides here, after a pause, resume or restart was waited out (idle-stop.cjs)
      const { stale, wasParked } = await PZ.clearParkForStop(w, worker_id); // wasParked: fix round #2, manager.cjs:351
      if (!stale) W.noteStoppedWhileSettled(w); // item 2 (wait.cjs:32): fixes the settled state too
      return doStop(w, mode, timeout_ms, { skipRowWrite: stale, treatPidAsDead: wasParked, by: by || (guard ? 'idle_stop' : 'unattributed') });
    }, { waitFor: guard ? LC.IDLE_STOP_WAIT : LC.STOP_WAIT }));
  }

  const forWorker = require('./for-worker.cjs').createForWorker({ workers, adopting, core, root, runId, ctx, writeFilesFor, agentDefaults }); // an unknown id is looked up in the store (for-worker.cjs)

  // Shared by `restart` and by `resume` (pause.cjs): `firstTextOverride(branch)` replaces `restartFirstText`'s own text when given; `appendMessage` follows
  // two newlines; `awaitFirstTurn: false` returns once the relaunch's `running` row lands. `forceReplace`: why (resume-fallback.cjs).
  const doRestart = require('./resume-fallback.cjs').withFallback((w, o) => restartBranch(w, o), (w) => writeRow(w, 'dead'), (w) => require('../core/kill-mark.cjs').isKilledLoose(root, w.id, w.pid, w.pidCreated));
  async function restartBranch(w, { forceReplace = null, firstTextOverride = null, appendMessage = null, awaitFirstTurn = true, first_turn_timeout_ms = 180000, onFirstText = null, skipDeadPidKill = false } = {}) {
    const worker_id = w.id;
    const old_pid = w.pid; let past = false; // past: the stop and the lease hold are behind this restart (relaunch-refused.cjs)
    RG.refuseIfRelaunching(w, 'restart'); // a Codex message's relaunch owns the window; this one waits its turn
    if (w.substrate === 'codex' && appendMessage) { // before anything is stopped or written: the caller's text alone (a floor of the line) over the cap is refused with the worker untouched
      // the branch is not known yet, so measure both shapes (resume and fresh) and take the smaller: the real line is never shorter than it
      const shapes = [null, w.sessionId].filter((r, i) => i === 0 || r).map((resume) => LS.buildSpec(w, exeFor, { resume, prompt: appendMessage, viaStdin: true })); // the text itself goes on stdin, so only the rest of the line is measured
      const floor = shapes.reduce((a, b) => (AL.commandLineLength(b.exe, b.args) < AL.commandLineLength(a.exe, a.args) ? b : a));
      AL.checkCommandLine(floor.exe, floor.args, { workerId: w.id, path: 'restart' });
    }
    // ADR 0026 amendment 2 (proposed): from here until launch() has moved w.launches, a death of this worker keeps its lease.
    const { d, hold, firstText, carried } = await RG.relaunching(w, writeRow, async () => {
      await w.queue; // the life before's rows land first (a death meanwhile keeps the lease: relaunch-guard.cjs)
      await LSET.rebuild(w, core); const d = decideBranch(w, forceReplace); const hold = await holdForLaunch(w, core); const carried = w.lostPending; // the task's files are held for this run, or nothing is touched; a death-released lease is granted back or reported
      W.settleHeld(w, ctx, 'pid-check-on-restart'); await w.queue; // a held death gets its dead row, and every row of the life before lands, before the relaunch
      if (w.child && P.pidAlive(w.pid)) PI.refuseIfStillLive(w, await doStop(w, 'graceful', 10000, { by: 'restart' }), 'restart', hold); // a process that did not end is never joined by a second
      // Fix round, should-fix finding: `skipDeadPidKill` (resume, pause.cjs) skips this branch — a park's own
      // pid is dead by construction, so treating it as a still-alive orphan risks killing a bystander that reused it.
      else if (!skipDeadPidKill && !w.child && PI.pidLive(w)) { // a record with no process by construction is never killed by its pid number
        const kr = await PI.killWorker(w); w.adoptedKill = kr.tree; await PI.settleAdoptedKill(w, kr, 'restart', hold);
      }
      w.stopRequested = false; past = true;

      const overridden = firstTextOverride ? await firstTextOverride(d.branch) : undefined;
      let firstText = overridden !== undefined ? overridden : await restartFirstText(w, d.branch, { core, ctx, hold });
      firstText = (await MP.relaunch(w, ctx, firstText, { fresh: d.branch === 'replace', message: appendMessage })) + leaseNote(hold) + lostNote(w) + (w.handedBack && overridden !== undefined ? '' : await require('./home-tree-note.cjs').note(w, core, hold)); // no tree for a worker that was just told it holds no task (pause.cjs, next-task.cjs); ADR 0042 decision 3: minus the rows already shown, only where that conversation still holds them
      if (d.branch === 'replace') {
        w.sessionId = null;
        require('./cost-carry.cjs').fresh(w); // a fresh session's total starts at zero: what the earlier sessions reported stays in the row
        w.parser = createParser(w.substrate);
      }
      if (onFirstText) onFirstText(firstText); if (!skipDeadPidKill) await LG.refuseIfPaused(ctx.core, ctx.runId, w, { restart: true }); // a run pause landing during the awaits above; a resume (skipDeadPidKill) runs while the run is still paused

      const resume = d.branch === 'resume' ? w.sessionId : null;
      await launch(w, w.substrate === 'claude-code' ? { resume } : { resume, prompt: firstText, path: 'restart-stopped' });
      return { d, hold, firstText, carried };
    }, (e) => RR.settle(w, e, writeRow, skipDeadPidKill, past)); // a refusal after the stop that no process follows ends in a dead row, its leases released (relaunch-refused.cjs)
    let init;
    await guarded(w, async () => {
      await writeRow(w, 'starting'); if (!skipDeadPidKill) await LG.holdIfPaused(ctx.core, ctx.runId, w, { restart: true });
      openWith(w, firstText);

      const t0 = now();
      const ready = await W.waitReady(w, 60000);
      if (!ready) {
        await failNoReady(w, 'the relaunched worker produced no ready event inside the startup window', { branch: d.branch, exited_before_ready: !!w.settled, launch_stderr: w.stderrLaunch });
      }
      const v = await RT(w, await verifyReady(w, ready, t0 + 60000), { opts: { resume: d.branch === 'resume' ? w.sessionId : null }, text: firstText, ms: 60000, begin: async () => { await writeRow(w, 'starting'); if (!skipDeadPidKill) await LG.holdIfPaused(ctx.core, ctx.runId, w, { restart: true }); } });
      if (!v.ok) await failNoReady(w, v.reason, { branch: d.branch });
      w.readyEvidence = v.evidence;
      require('./lost-tasks.cjs').stated(w, carried); // the process is ready and has the text: only now is each loss it carried stated (a start that fails keeps them for the next relaunch)
      init = W.noteInit(w, v.ready || ready); // ADR 0021 decisions 3 and 4
      const reran = await writeRow(w, 'running') || (await awaitSettled(w), null);
      if (!reran && w.state !== 'idle') {
        await failNoReady(w, `the relaunched worker reached ready but its pid ${w.pid} was no longer alive when the running row would have been written`, { branch: d.branch });
      }
    }, { parkOnFailure: skipDeadPidKill }); // a failed resume goes back to parked (start-fail.cjs)
    const turn = awaitFirstTurn ? await W.waitTurn(w, first_turn_timeout_ms) : null;
    await w.queue;
    return {
      worker_id, branch: d.branch, reason: d.reason, cache_cold: d.cache_cold === true, old_pid, new_pid: w.pid,
      session_id: w.sessionId, checkpoint_id: (turn && turn.checkpoint_id) || w.lastCheckpointId,
      first_turn_usage: turn ? turn.usage : null, first_turn_timed_out: awaitFirstTurn ? turn === null : null,
      permission_mode_degraded: init.permission_mode_degraded, surface: S.surfaceFields(w.readyEvidence), instructions: I.instructionsFields(w.instructions), // F4
      worker: W.rowOf(w, w.state, ctx), first_turn_awaited: awaitFirstTurn, ...leaseField(hold),
    };
  }

  // No waitFor: a pause, resume or another restart in flight refuses this one E_BUSY; a fully paused
  // worker is refused E_PAUSED. 6e-5 item 4: the slot covers only the relaunch, up to its 'running' row,
  // so a `stop` during the first turn is never held behind it. 6e-6 item 1 (carried item 1, manager.cjs:460):
  // `w.restartInFlight` names only the relaunch, cleared the instant it settles — a second `restart`
  // arriving during it shares that promise; one after starts its own, so a `stop` during the first turn,
  // then a fresh `restart`, relaunches again rather than returning the first's receipt. Once the relaunch
  // has settled, each caller waits for its own first turn.
  // ADR 0048: over MCP the call must answer inside MCP_TOOL_TIMEOUT (120 s). `mcp_budget_ms` (set only by the MCP adapter, about
  // 100 s) is the total this call may spend, the stop, the relaunch and the first turn together. When the relaunch or the first
  // turn is not done by then the call is not held: it returns `first_turn_awaited: false`, status `not ready yet`, and the
  // relaunch carries on (the slot is released when it ends, and a failed one writes its own dead row), so the caller ends its turn
  // and waits for the wake as after a spawn. The CLI passes no budget and is unchanged.
  async function restart({ worker_id, first_turn_timeout_ms = 180000, mcp_budget_ms = null, note = null, next_task = false }) { // note: belay's own words after the first text (policy-return.cjs); next_task: a step of the plan starts it for its next task (next-task.cjs)
    require('./shutdown-gate.cjs').refuse(shutdownFlags, 'restart', { worker_id }); // before the slot: a refusal has no effect
    await require('./paused-gate.cjs').refuseSpawnIfPaused(ctx.core, ctx.runId, { restart: true }); // a paused run starts no new work, an interactive one too for a restart; a parked worker's resume is not a restart
    const bud = createBudget(mcp_budget_ms);
    const { budgeted, left, within } = bud;
    const w = await forWorker(worker_id);
    const oldPid = w.pid;
    const earlyReceipt = () => ({
      worker_id, branch: null, reason: null, old_pid: oldPid, new_pid: w.pid === oldPid ? null : w.pid, session_id: w.sessionId, checkpoint_id: w.lastCheckpointId,
      first_turn_usage: null, first_turn_timed_out: null, first_turn_ended_by: null, worker: W.rowOf(w, w.state, ctx), first_turn_awaited: false,
      status: 'not ready yet', relaunch_in_flight: true, restart_path: 'early_return', elapsed_ms: bud.elapsed(),
    });
    let p = w.restartInFlight;
    if (!p) {
      RG.refuseIfRelaunching(w, 'restart'); // before runOp, which cancels an evaluation in flight: a refused restart has no effect (invariant 5)
      p = LG.afterOp(w, PZ.pause, LC.runOp(w, 'restart', () => { // a run pause held for this relaunch is parked once it is up (launch-gate.cjs)
        PZ.refuseIfPaused(w);
        return (next_task ? require('./next-task.cjs').restartFor(w, doRestart) : doRestart)(w, { first_turn_timeout_ms, awaitFirstTurn: false, ...(note ? { appendMessage: note } : {}) });
      }, {}));
      w.restartInFlight = p;
      const clear = () => { if (w.restartInFlight === p) w.restartInFlight = null; };
      p.then(clear, clear);
    }
    const relaunched = await within(p);
    if (relaunched === EARLY) { p.catch(() => {}); return earlyReceipt(); }
    // 6e-6 item 2 (carried items 1 and 5): the wait also ends on the worker's own exit (`turn.exited`),
    // never the rest of `first_turn_timeout_ms`. A pause's own interrupt (`turn.paused`) lands well
    // before the park's exit and row write, waited out here too, so `worker` reads `paused`, not `running`.
    // A fast first turn can end while the relaunch still writes its `running` row: read, never waited out.
    const waitMs = budgeted ? Math.max(1, Math.min(first_turn_timeout_ms, left())) : first_turn_timeout_ms;
    const turn = await waitTurnOrLanded(w, waitMs);
    if (turn && turn.paused) await W.waitExit(w, PARK_SETTLE_WAIT_MS);
    await w.queue;
    const base = { ...relaunched, worker: W.rowOf(w, w.state, ctx), checkpoint_id: (turn && turn.checkpoint_id) || w.lastCheckpointId };
    if (turn === null && budgeted && waitMs < first_turn_timeout_ms) return { ...earlyReceipt(), ...{ relaunch_in_flight: false, branch: relaunched.branch, reason: relaunched.reason, new_pid: relaunched.new_pid, session_id: relaunched.session_id, checkpoint_id: base.checkpoint_id, worker: base.worker } };
    return {
      ...base,
      first_turn_usage: turn && !turn.exited ? turn.usage : null, first_turn_timed_out: turn === null,
      first_turn_ended_by: turn === null ? 'timeout' : (turn.exited ? 'exit' : 'turn'), first_turn_awaited: true, restart_path: 'awaited', elapsed_ms: bud.elapsed(),
    };
  }

  const wait = createWait({ workers, get, core }); // core: the leases behind idle_without_task (ADR 0058, the idle-workers amendment)
  // build step 6e-4 (ADR 0023 amendment 2): pause parks the worker; resume relaunches it through doRestart.
  const PZ = createPause({ core, forWorker, doStop, doRestart, runOp: LC.runOp, adapterPid: ctx.adapterPid, writeRow, shutdownFlags });
  const message = createMessage({ core, ctx, forWorker, refuseIfPaused: PZ.refuseIfPaused, sendStdin, launch, guarded, writeRow });

  const list = () => LIST.listWorkers(workers, core);

  // build step 6e-5 design item 1: moved into lifecycle.cjs, verbatim apart from the left_parked skip.
  // build step 6i-2 design item 3 (R4): `markClosed` flips shutdownFlags only once every worker has
  // been asked to stop and its queue drained (lifecycle.cjs's own ordering), never before.
  const shutdown = () => LC.shutdown(workers, {
    stop, core, clearPoll: () => { if (poll) { clearInterval(poll); poll = null; } },
    markBegun: () => { shutdownFlags.begun = true; }, markClosed: () => { shutdownFlags.closed = true; }, markClosing: () => { shutdownFlags.closing = true; },
    markOwnerGone: () => { shutdownFlags.ownerGone = true; return shutdownFlags.paired; },
    beforeStop: (ms) => NR.drainVerdicts(ctx, ms),
    onDrained: () => MP.runEnd(ctx),
  }).then((res) => WT.closeRun(workers, runId, res, { dataDir: root })); // the workers' temp folders go with the run, but not those the shutdown left running or parked

  const manager = {
    spawn, message, stop, restart, list, shutdown,
    standDown: (a) => require('./stand-down.cjs').standDown(manager, ctx, a), // a worker whose task moved or ended is told, and stopped if it will not take the notice (stand-down.cjs)
    wait, pause: PZ.pause, resume: PZ.resume,
    waitFacts: () => require('./wait-facts.cjs').byWorker(core, workers.values()), // the per-worker facts `status` carries (idle_without_task, previous_row_dropped)
    // Read-only handles for tests and for the CLI's own views. Neither writes.
    _worker: (id) => workers.get(id), dropTemp: (id) => { WT.closeRun(new Map([[id, { id }]]), runId, {}, { dataDir: root }); }, // a stopped stage child's temp folder: its manager is never shut down (stage-job.cjs)
    // Which trees does this worker hold: its unreleased leases [{ lease_id, task_id, tree }], read from the store (lease-set.cjs); dropLease: a reassign or a cancel the adapter made.
    heldLeases: (id) => (workers.has(id) ? LSET.held(workers.get(id), core) : Promise.resolve([])), dropLease: ({ worker_id, task_id }) => LSET.drop(workers.get(worker_id), { task_id }),
    // A task_assign to this live worker: the task it holds now. Restart, park-resume, death handling, the memory records and the worker
    // row read `taskId`, so it follows the assignment (the spawn's task is no longer the worker's).
    retask: ({ worker_id, task_id, spec, review, rule, lease_id = null, task = null, scratch = null }) => {
      const w = workers.get(worker_id);
      if (!w || !task_id) return false;
      if (scratch && w.substrate === 'codex') w.scratchDir = scratch; // a review given by task_assign: the folder the text names must be writable on the next turn; never cleared by a later task (it is the worker's own, removed at run close)
      require('./lost-tasks.cjs').noteWorked(w); w.taskId = task_id; w.taskSpec = typeof spec === 'string' ? spec : ''; w.review = review || null; w.handbackRule = rule || ''; w.treeSentence = require('./tree-line.cjs').treeLine(task, w.substrate, CT.goesToTree(w)); LSET.add(w, lease_id, task_id, task); require('./researcher-watch.cjs').begin(w, ctx);
      return true;
    },
    // The note-review brief for a verdict task assigned to this live worker (task_assign appends it, as a spawn does).
    reviewTail: ({ worker_id, task_id }) => { const w = workers.get(worker_id); return w ? NR.reviewTail(ctx, { id: w.id, taskId: task_id, set lastError(v) { w.lastError = v; } }) : ''; },
    _waitTurn: (id, ms) => waitTurnOrLanded(get(id), ms),
    _waitExit: (id, ms) => W.waitExit(get(id), ms),
    _killSurvivor: (id) => (workers.has(id) ? LC.killSurvivor(workers.get(id), null) : null), // a child by its live handle and exact pid (lifecycle.cjs)
    refuseStarts: () => require('./shutdown-gate.cjs').begin(shutdownFlags), startsRefused: () => require('./shutdown-gate.cjs').begun(shutdownFlags), // from now every spawn, restart, resume and relaunch is refused E_SHUTDOWN (shutdown does the same at its entry); startsRefused asks whether it has begun
    _closing: () => shutdownFlags.closing, _closed: () => shutdownFlags.closed, // flipped by shutdown once every worker is stopped (lifecycle.cjs)
    _flags: () => shutdownFlags, idleStop: (row) => require('./idle-stop.cjs').stopIfIdleDone(manager, ctx, row), // ADR 0058: the stop_idle_on_done lever
  };
  ctx.manager = manager; // the memory jobs spawn the review job through it
  return manager;
}

module.exports = { createRunManager, POLL_MS, CLAUDE_RESUME_WINDOW_MS, CODEX_RESUME_WINDOW_MS };
