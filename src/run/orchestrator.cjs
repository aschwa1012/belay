'use strict';
// orchestrator.cjs — build step 5a, amended by 5a-2,
// 5a-3, 5a-4, 5b, 5b-2, 5b-3 and 5b-4. Owns
// the headless orchestrator child: writes its files, spawns it, parses its stdout, verifies it became
// ready, tracks idle/busy against the store, wakes it when a worker of this run finishes a turn or
// dies, holds its stdin open while one is mid-turn or a wake is unanswered, and closes it (or kills
// the child on a timeout, SIGINT, the close-grace deadline, or a `belay stop`) when it should end.
// The one export is `runOrchestrator`; everything else here is private to it.
// 5a-2: an `error` path for a spawn failure; one poll chain guarded against a second `turn_end` in
// the same stdout chunk; holds recorded as moments, not one row per tick; a `polls` count; a failed
// store read holds rather than closing stdin (fail-closed); the ready gate engages synchronously so
// a same-chunk second init can never re-run it; `close_grace_ms` bounds the stdin-close wait, named
// by `orchestrator.killed_after_close`.
// 5b closes ADR 0015's "a worker's death does not wake anyone" and the first-turn-only mid-turn
// rule: the poll chain runs the run's whole life, reads every worker state, diffs the store's rows
// against the previous baseline (`src/run/wake.cjs`, pure) and writes a wake to stdin for every turn
// end or death, idle or mid-turn alike. Mid-turn is the store's own `mid_turn` column (`worker.cjs`'s
// `rowOf`), not a turns heuristic. 5b fix round: `orchestrator_idle_at_write` reads `state.idle` at
// the write itself, not a stale pre-read snapshot; `expireStalePendingWrites` bounds an unanswered
// write's hold on stdin by `mcp_tool_timeout_ms` without marking it answered.
//
// 5b-2: a wake (or the prompt) is unanswered from its stdin write until a turn end whose own
// `answers_write` names that exact write's index — never merely "the next" turn end, the pre-5b-2
// rule this header and `awaitingWakeIds` below still described until now.
// `parsers.cjs` correlates a turn to a write by the order of `system/init`; a match stamps that
// write's wake record `answered_at_ms`, and `answers_write: null` counts as externally triggered.
// `expireStalePendingWrites` stamps a given-up entry `expired: true`, so every record in `wakes[]`
// ends with exactly one of `answered_at_ms`, `expired`, or neither. The wake-correlation fix adds a
// second answer, the substrate's `command_lifecycle` `completed` for the uuid each write now carries,
// because a write folded into a running turn gets no init of its own (pending-writes.cjs).
// 5b-4 (the death-wake race): the manager's detector settles a death 15 ms to 1,000 ms after the
// process actually dies (its `exit` event, or its 1,000 ms pid poll; a poll-found death waits up to
// POLL_EXIT_HOLD_MS more for the exit event's code, so the grace is exit-hold.cjs's DEATH_GRACE_MS). A poll landing inside that
// window used to see a dead pid on a non-terminal row and, by the 5a rule below, close stdin before
// the detector's `dead` row arrived — the death never announced. `diffWorkers` now derives
// `pending_deaths` for such a row; the idle close (`pollOnce`) holds on one up to `DEATH_GRACE_MS`.
//
// 6f, ADR 0023 amendment 3: the run pause, its own state in `run-hold.cjs` — this file gains only the calls into it.

const fs = require('node:fs');
const path = require('node:path');

const L = require('./launch.cjs');
const P = require('./process.cjs');
const { createParser } = require('./parsers.cjs');
const { verifyClaudeReady, initFacts } = require('./ready.cjs');
const I = require('./instructions.cjs'); // ADR 0024 amendment 1
const S = require('./surface.cjs');// ADR 0024, S2 fix round F4: the surface fields the run result carries
const { buildOrchestratorBlock } = require('./orchestrator-block.cjs'); // F4: moved out to keep this file at or under 500 lines
const { createExitTracking } = require('./orchestrator-exit.cjs'); // fix round 2: moved out for the same reason
const { diffWorkers, wakeText, isMidTurn, createHoldRecorder } = require('./wake.cjs');
const PW = require('./pending-writes.cjs');
const { createUsage } = require('./orchestrator-usage.cjs'); // W2-3 (S4b): the orchestrator's own token and cost receipt
const { createRunHold } = require('./run-hold.cjs');

const fwd = (p) => String(p).split('\\').join('/');

// 5b-4: what it bounds is exit-hold.cjs's: the detector's landing, pid-poll exit-event hold included. Not a spec key.
const { DEATH_GRACE_MS, ORPHAN_GRACE_MS } = require('./exit-hold.cjs');
// Tests only: each new hold moment as a JSON line, so a test acts on what a poll saw rather than guessing when it ran.
const HOLDS_FILE = process.env.BELAY_TEST_MODE === '1' ? (process.env.BELAY_TEST_HOLDS_FILE || null) : null;

// spec: { worktree, promptText, orchestratorDir, model, allowedTools, startupTimeoutMs, timeoutMs,
//         mcpToolTimeoutMs, pollMs, closeGraceMs, silentAfterMs }. onAttached({ pid }) performs run.attach as the
// CLI's operator identity, in-process: by the time this function is called the CLI has already
// elected itself the store owner (5a-2, `core.becomeOwner()`), so the write can no longer land on
// another owner. It is called once, between the spawn and the prompt going onto stdin, exactly as
// TASK.md's step 5 fixes. `stopControl` (build step 5c, may be undefined) is handed the one hook a
// `belay stop` needs: the child's pid, a derived-facts view of whether it has exited, and a way to
// end it the same way the stdin-close rule does.
async function runOrchestrator({ core, runId, dataDir, spec, onAttached, stopControl, interrupt = null }) { // interrupt: the run's Ctrl-C handler, which outlives this call (run-interrupt.cjs)
  const t0 = Date.now();
  const {
    worktree, promptText, orchestratorDir, model, allowedTools,
    startupTimeoutMs, timeoutMs, mcpToolTimeoutMs, pollMs, closeGraceMs, effort = null,
  } = spec;

  const mcpPath = L.mcpServerPath(); const PO = require('./pass-orchestrator.cjs'), passMode = PO.modeFor(spec.agentDefaults || null), pass = PO.options({ mode: passMode, defaults: spec.agentDefaults || null, effort }); // worker_surface pass: the user's own setup (pass-orchestrator.cjs)
  const bind = await require('./bind-launch.cjs').bindOrchestrator(core, runId); // ADR 0045 decision 2: the owner is this process's own, so the bind is in process
  const written = L.writeOrchestratorFiles({
    dir: orchestratorDir, runId, dataDir, mcpPath, settingsPath: L.userSettingsPath(), cwd: worktree, // ADR 0024
    agentDefaults: spec.agentDefaults || null, bind, stopIdleOnDone: !!spec.stopIdleOnDone, permissionPrompt: !!spec.permissionPrompt, allowAttribution: !!spec.allowCommitAttribution, killGuard: true, pass, // ADR 0058; ADR 0024 amendment 7
  });
  fs.writeFileSync(path.join(written.dir, 'prompt.txt'), promptText);

  const instructions = require('./run-instructions.cjs').forOrchestrator({ dataDir, runId, worktree, dir: written.dir, pass: !!pass }); // ADR 0024 amendment 1: at spawn; the run's frozen project files when there are any; none for a pass launch
  // The one mode this launch asks for: checked against the list, passed to the launch, and held against the mode the session reports.
  const permissionMode = L.DEFAULT_PERMISSION_MODE;
  require('./permission-modes.cjs').checkRequested(permissionMode);
  const argv = L.orchestratorLaunchArgv({
    mcpJsonPath: written.mcpJsonPath, settingsPath: written.settingsPath, model, allowedTools, permissionMode,
    appendSystemPromptFile: instructions.path, effort, pass: !!pass, disallowed: pass ? pass.denied : [], // ADR 0028 decision 5
  });
  const { command, prefixArgs } = L.resolveExe(L.claudeExe());
  const fullArgs = [...prefixArgs, ...argv];
  const argvHash = L.writeArgvJson(written.dir, { exe: command, args: fullArgs, cwd: worktree });

  const env = L.buildEnv(process.env, { substrate: 'claude-code', cwd: worktree, orchestrator: true, connectorsOff: !!pass && !pass.connectors.allowed.length, connectorsOn: !!pass && pass.connectors.allowed.length > 0 });
  env.MCP_TOOL_TIMEOUT = String(mcpToolTimeoutMs);

  const child = P.spawnWorker({ exe: command, args: fullArgs, cwd: worktree, env, stdin: 'pipe' });

  const state = {
    sessionId: null, turns: 0, skippedTurn: null, externallyTriggeredTurns: 0,
    readyVerified: false, readyGateStarted: false, readyMs: null, idle: false, laterInits: 0, surface: null, instructions: I.instructionsFields(instructions),
    holds: [], polls: 0, endedBy: null, finishing: false, boundStarted: false,
    killedAfterClose: false, exitCode: null, exitSignal: null,
    // 5b: wakes written (and suppressed) this run, the per-worker turn/state baseline diffWorkers
    // compares against, and the FIFO of what each stdin write was for (null for the prompt, a
    // worker id for a wake), keyed by the parser's write index and removed by its own `answers_write`.
    // 5b fix round (review 2 finding 2): `wakesExpired` names a pendingWrites entry this run gave up
    // waiting on — see `expireStalePendingWrites` below.
    wakes: [], wakesSuppressed: [], wakesExpired: [], baseline: {}, pendingWrites: [], ...spec.history, // history: a run that goes on begins from what its earlier life left (run-history.cjs: baseline, evalSeen)
    stdinError: null,
  };
  // A write to a pipe the child has already closed fails as an asynchronous 'error' event, not a throw;
  // with no listener Node crashes this process. Record it; the exit handler still settles the run.
  if (child.stdin) child.stdin.on('error', (e) => { state.stdinError = { code: e && e.code, message: e && e.message }; });

  const streamFiles = require('./stream-files.cjs').openStreamFiles(written.dir); // stream.jsonl and stderr.txt; output read after the settle is appended by path
  const parser = createParser('claude-code');
  const usage = createUsage();
  const silence = require('./orchestrator-silence.cjs').createOrchestratorSilence({ thresholdMs: spec.silentAfterMs, ticking: true }); // an open turn with no output for silent_after_ms no longer holds the run open
  let pollHandle = null;
  let pollInFlight = false; // 5a-2: at most one store read at a time, guard not a queue
  let pollByTurnEnd = false; // whether the read in flight was started by a turn end
  let pollReadDone = false, pollAgain = false; // the pass's read is done; a turn end landed after it, so poll once more
  const deadPids = require('./dead-pids.cjs').createDeadPids({ graceMs: DEATH_GRACE_MS, adapterAlive: (pid) => !!pid && P.pidAlive(pid) });
  const holdRecorder = createHoldRecorder(); // wake.cjs (design item 9): moved out of this file
  const leftovers = require('./orchestrator-leftovers.cjs').createLeftovers({ child, P, state, core, runId }); // ADR 0054 amendment 2
  const preClose = require('./pre-close-wake.cjs').createPreCloseNotice({ core, runId }); // ADR 0065 amendment 1
  const callWatcher = require('./call-wake.cjs').createCallWatcher({ core, runId });
  const { writeStdinLine, writeWake } = require('./orchestrator-writes.cjs').createWrites({ child, state, parser, silence, t0, getHold: () => hold, planned: { value: () => planned.value() }, dataDir, runId, wakeText, defer: (ev) => budgetClose.defer(ev) });
  const bg = require('./orchestrator-bg.cjs').createOrchestratorBg(); // its own background work holds the idle close (orchestrator-bg.cjs)
  const bgNote = require('./background-hold-note.cjs').createBackgroundHoldNote({ core, log: (m) => streamFiles.stderr(`belay: ${m}\n`) });
  const outage = require('./headless-outage.cjs').create({ runId, writeWake }); // a store that cannot be read, told to the orchestrator (headless-outage.cjs)
  const policyWatcher = require('./policy-wakes.cjs').createPolicyWatcher({ core, runId, enabled: !!spec.policy, dataDir }); // ADR 0073: the exceptions of a run under a plan
  const budgetClose = require('./budget-close.cjs').createBudgetClose({ budget: spec.budgetWake || null, core, runId, state, exceptions: () => policyWatcher.active(), getWriteWake: () => writeWake }); // a finished run ends though its last turn reached the budget
  const planned = require('./planned.cjs').createPlanned({ core, runId }); // whether the run has a plan, read from the store (the same rule on every delivery path)
  const noteWatcher = require('./note-wake.cjs').createNoteWatcher({ core, runId, enabled: !!spec.notes }); // wave 4: a refuted note wakes the orchestrator (notes runs only)
  let readyTimer = null, sigintHandler = null;

  // A15 fix round: forwards writeStdinLine's 3rd arg (the wake record) — dropping it left a held
  // wake resume() redelivers permanently unanswered/unexpired (a15 drive 2026-09-25T22-35-24Z).
  // 6f-2 design item 9: the timeout clock (armTimeout/clearTimeoutClock/getTimeoutRemaining, `6f, amendment
  // 3 decision 2`) moved wholesale into run-hold.cjs to keep this file under its own line budget; `hold`
  // now owns it, `onDeadline` the one callback it needs back (function declarations hoist, so this call
  // may name `closeThenKillOnDeadline` ahead of its own textual declaration below).
  const hold = createRunHold({
    child, getIdle: () => state.idle, onDeadline: (reason) => closeThenKillOnDeadline(reason, { own: true }),
    writeStdinLine: (text, id, rec) => writeStdinLine(text, id, rec), wakeText, pushWake: (rec) => state.wakes.push(rec),
    suppressWake: (rec) => state.wakesSuppressed.push({ ...rec, reason: 'stdin was broken when this wake was resumed' }),
    // 6f-2 design item 5 (run-hold.cjs:133): every record's `at_ms` counts from this run's own t0, like
    // every entry in `wakes[]` already does — never the wall clock.
    nowMs: () => Date.now() - t0,
  });
  const turnError = require('./orchestrator-turn-error.cjs').createTurnError({ hold, nowMs: () => Date.now() - t0, closing: () => state.finishing && state.endedEarly !== 'exited' }); // whether the latest turn failed on its own

  function clearTimers() {
    if (pollHandle) { clearTimeout(pollHandle); pollHandle = null; }
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
    if (state.stallTicker) { state.stallTicker.stop(); state.stallTicker = null; } // the stall watcher's awake clock (stall-wake.cjs of)
    hold.clearTimeoutClock(); silence.stop();
    if (sigintHandler) { process.off('SIGINT', sigintHandler); sigintHandler = null; }
    if (interrupt) interrupt.orchestratorGone(); // the caller's handler stays for the close
  }

  async function killChild() {
    // ADR 0039: the handle first. A child whose exit was already observed is never killed by its pid.
    if (child.exitCode === null && child.signalCode === null && P.pidAlive(child.pid)) {
      const r = await P.killProcess(child).catch(() => null);
      state.kill = r ? { signalled_at: r.signalled_at || null, snapshot_ms: Number.isFinite(r.snapshot_ms) ? r.snapshot_ms : null, killed_processes: (r.tree && r.tree.killed_processes) || [] } : null; // ADR 0048 decision 7: a test measures from the signal; killed_processes: the tree this signal ended, named from the snapshot taken before it
    }
  }

  // Closes stdin (idempotent — every caller of this function may have already closed it) and bounds
  // whatever happens next: wait up to close_grace_ms for the child to exit on its own, then kill it
  // tree-first. Used by step 9's timeout/interrupt path AND by the ordinary "no worker mid-turn, no
  // wake unanswered" close (`pollOnce`, below): an orchestrator that does not exit when its stdin closes must
  // not make `belay run` permanent, so the same bound applies regardless of which rule closed stdin.
  // `reason` is recorded only the first time (the first rule here owns `ended_by`); the wait-then-kill bound runs
  // exactly once (`state.boundStarted`). `killed_after_close` (5a-2) names whether the bound had to act: a run whose
  // orchestrator ignored its closed stdin returns a non-zero exit code even though `ended_by` is the stdin rule's sentence.
  async function closeThenKillOnDeadline(reason, { own = false } = {}) {
    bgNote.end(); // the close has begun: the run row stops saying that it waits
    if (!state.finishing) {
      state.finishing = true;
      state.endedBy = reason;
      if (own) await require('./orchestrator-git-wait.cjs').waitForGit(state, reason); // an end of the run's own making waits for belay's own git calls (orchestrator-git-wait.cjs); the kill bound below starts after
    } else require('./orchestrator-git-wait.cjs').cut(state, reason); // a stop or the time bound during that wait ends it, and the record says so
    await leftovers.capture(); // its shell's descendants, before the close orphans them
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* already gone */ }
    if (state.boundStarted) return;
    state.boundStarted = true;
    const wait = P.waitPidGone(child.pid, { timeoutMs: closeGraceMs, intervalMs: 100 });
    const gone = await (interrupt ? interrupt.race(wait) : wait);
    if (gone === null && child.exitCode === null && child.signalCode === null) { state.killedAfterClose = true; await killChild(); }
  }

  // 5c: `belay stop`'s facts, set by a second 'exit' listener after the one that finalises state.
  // Moved out to orchestrator-exit.cjs (fix round 2, line budget); `getExitFacts` replaces reading the
  // bare `exitFacts` variable directly below.
  const { noteExit, stopForControl, getExitFacts } = createExitTracking({ child, state, t0, closeThenKillOnDeadline });

  async function abortForReadyFailure(reason) {
    if (state.finishing) return;
    state.finishing = true;
    state.endedBy = reason;
    await killChild();
  }

  // A moment, not a tick (5a-2, 5b-4, 6f design item 1, 6f-2 design item 1): `holdRecorder` (wake.cjs)
  // does the actual work now, keeping this file under its own line budget; `live` is 6f-2's own addition.
  function recordHold(turn, busy, awaiting, establishedBy, pendingDeaths, parked, live) {
    const n = state.holds.length;
    holdRecorder.record(state.holds, Date.now() - t0, turn, busy, awaiting, establishedBy, pendingDeaths, parked, live);
    if (HOLDS_FILE && state.holds.length > n) { try { fs.appendFileSync(HOLDS_FILE, JSON.stringify(state.holds[n]) + '\n'); } catch { /* best effort */ } }
  }

  // The unanswered-write bookkeeping, its two answers and its expiry at `mcp_tool_timeout_ms` (the
  // bound ADR 0015 §1 gives every orchestrator tool call) live in pending-writes.cjs.
  const expireStalePendingWrites = () => PW.expireStale(state, Date.now() - t0, mcpToolTimeoutMs);
  const awaitingWakeIds = () => PW.awaitingIds(state, Date.now() - t0, mcpToolTimeoutMs);

  // The stdin writes (writeStdinLine, writeWake) live in orchestrator-writes.cjs, built where `outage` below needs them.

  // 5b: one poll chain for the run's whole life, from the moment the ready check begins until the
  // run is finishing — not only while the orchestrator is idle, because a worker can finish a turn
  // or die while the orchestrator is mid-turn, and that wake must reach stdin the moment it is found
  // (ADR 0015's evidence: a wake does not wait for an idle moment). Started synchronously from the `ready` event itself (`handleEvent`), after the synchronous `verifyClaudeReady` check has already run (S2 fix round 3), so that a worker's turn
  // ending inside the orchestrator's own first stdout chunk — ready and its own first turn end can
  // arrive in the very same chunk — is still caught by a read that began before that chunk's later
  // events set the orchestrator busy or idle. 5a-2's guards still hold: at most one store read in
  // flight, and a failed read does not fail open. Every state is read (not just starting/running) so
  // a death is seen. The stdin-close decision is made only while idle (the freshest `state.idle`, not
  // the snapshot): no worker of this run mid-turn (the store's own `mid_turn` column, every turn), no wake still unanswered, and (5b-4) no non-terminal row whose pid just died
  // still inside its detector grace.
  // The guard covers the whole pass, not only the read: a second pass could close stdin under the first's unwritten wakes.
  // A turn end during the pass sets `pollAgain`: it skips its idle close (its rows predate the turn) and polls once more, on
  // fresh rows, when it ends. Each core call is bounded by the client's 30 s timeout (call-limits.cjs): a stalled owner delays wakes, not wedges them.
  async function pollOnce(byTurnEnd = false) {
    if (state.finishing || pollInFlight) return;
    pollInFlight = true; pollReadDone = false; pollAgain = false;
    try { await pollPass(byTurnEnd); } finally { pollInFlight = false; }
    if (pollAgain && !state.finishing) { if (pollHandle) { clearTimeout(pollHandle); pollHandle = null; } pollOnce(true); }
  }

  async function pollPass(byTurnEnd) {
    pollByTurnEnd = byTurnEnd;
    const turnAtStart = state.turns;
    let list = null, failReason = null;
    try { list = await core.worker.list({}); }
    catch (e) { failReason = (e && (e.code || e.message)) || String(e); outage.failed(e); }
    state.polls += 1;
    pollReadDone = true;
    // A turn end whose poll was skipped because a read the ready event or the timer started was in flight is the turn a hold from
    // this read names, not the turn the read started at (stale); one skipped after the last pass's read was done is the turn this re-poll names.
    // A later turn end in the same chunk as the end that started this read is neither.
    const turnAtCall = state.skippedTurn == null ? turnAtStart : state.skippedTurn;
    state.skippedTurn = pollAgain ? turnAtCall : null; // a turn end during the read keeps its turn for the re-poll
    if (state.finishing) return; // the run ended while this read was in flight

    if (failReason !== null) {
      if (state.idle) recordHold(turnAtCall, null, awaitingWakeIds(), `worker.list failed: ${failReason}`);
      await budgetClose.notEnded(await budgetClose.over()); if (state.finishing) return; // nothing can be said about the workers: a run over its budget is paused
      pollHandle = setTimeout(pollOnce, pollMs);
      return;
    }

    if (spec.budgetWake) spec.budgetWake.tick(list.workers || []); // the live workers' turns in flight and, with the lever on, the check, while the orchestrator is silent
    const rows = deadPids.apply(list.workers || []); // a pid seen dead stays dead: a reused number is not the worker (dead-pids.cjs)
    const nowMs = Date.now() - t0;
    const { events, next, pending_deaths } = diffWorkers({
      prev: state.baseline, rows, runId, nowMs, graceMs: DEATH_GRACE_MS,
      orphanGraceMs: ORPHAN_GRACE_MS, adapterAlive: (pid) => !!pid && P.pidAlive(pid), sinceAt: t0,
    });
    state.baseline = next;
    const evs = (await require('./release-eval.cjs').enrichWakes(core, runId, events.filter((e) => !require('./job-prefixes.cjs').isJobId(String(e.worker_id))), state.evalSeen || (state.evalSeen = new Map()), { holdMs: require('./release-eval.cjs').holdMs(), workers: rows, dataDir })).concat(await noteWatcher.poll(), await callWatcher.poll(), await policyWatcher.poll(state.evalSeen), await require('./stall-wake.cjs').of(state, { core, runId, dataDir, planned: () => planned.value(), awakeTime: !state.finishing }).pollSettled(state.evalSeen, policyWatcher.snapshot(), rows), spec.budgetWake ? spec.budgetWake.takeWakes() : [], (state.timeWake || (state.timeWake = require('./time-wake.cjs').createTimeWake({ totalMs: timeoutMs, remaining: () => hold.getTimeoutRemaining(), armed: () => !!policyWatcher.snapshot() || planned.value() }))).poll());
    if (evs.some((e) => e.event === 'death')) await planned.check(); // a death has a second delivery path once the store shows a plan (planned.cjs)
    await require('./digest-wake.cjs').writeAll(evs, { core, dataDir, runId, state, writeWake, armed: () => !!policyWatcher.snapshot() || planned.value() }); // ADR 0058 amendment 4: a turn_end carries its release evaluation; ADR 0074 amendment 2: the steps belay took follow the wakes
    outage.read(policyWatcher.snapshot()); if (state.finishing) return; // a wake's own write may have found the child already gone

    const over = await budgetClose.over(); if (state.finishing) return; // the last turn end took the run past its budget: end it or pause it, below
    if (pollAgain) { pollHandle = setTimeout(pollOnce, pollMs); return; } // a turn ended after the read: decide on the re-poll's rows
    state.heldByBackground = false; // set by the idle close when nothing but the orchestrator's background work holds it
    state.closeNextPass = false;
    if ((state.idle || silence.check()) && await require('./orchestrator-idle-close.cjs').idleClose({ over, budgetClose, silence, turnError, state, rows, runId, pending_deaths, turnAtCall, hold, awaitingWakeIds, callWatcher, bg, recordHold, preClose, writeWake, closeThenKillOnDeadline, policyWatcher, stall: require('./stall-wake.cjs').of(state, { core, runId, planned: () => planned.value() }), flushDigest: require('./digest-wake.cjs').closer({ core, dataDir, runId, state, writeWake, armed: () => !!policyWatcher.snapshot() || planned.value() }) })) return;
    await budgetClose.notEnded(over, state.closeNextPass); if (state.finishing) return;
    await bgNote.sync(state.heldByBackground ? bg.holding() : null, hold.getTimeoutRemaining()); if (state.finishing) return;
    pollHandle = setTimeout(pollOnce, pollMs);
  }

  function handleEvent(ev) {
    // ADR 0008 §5: a repeat init for a session already seen is not a restart (a cross-session turn,
    // or step 5b's own wake, both land as a second system/init in the same or a later stdout chunk).
    // 5a-2: the gate is engaged synchronously — `state.readyGateStarted` flips the instant the first
    // ready event is seen — rather than waiting on `state.readyVerified`, which only flips inside a
    // `.then`, at least one microtask after this synchronous event dispatch. Gating on the verified
    // flag alone left a window: a second init in the SAME chunk, carrying a DIFFERENT session id (so
    // not a mere repeat), could re-run the gate before the first check had a chance to land, and kill
    // an already-ready run on the second init's own mcp_servers. A later init is counted and opens a turn.
    if (ev.kind === 'ready') usage.onInit(ev);
    if (ev.kind === 'model_fallback') { usage.onModelFallback(ev); require('./model-fallback-note.cjs').noteOrchestratorFallback(core, ev, (m) => streamFiles.stderr(`belay: ${m}\n`)); } // live on the run row; a failed write only logs
    if (ev.kind === 'ready' && !state.finishing) {
      if (ev.repeat || state.readyGateStarted) {
        state.laterInits += 1;
        state.idle = false; // each init opens a turn (parsers.cjs openTurns) and its turn_end sets idle again: never idle while thinking
        return;
      }
      state.readyGateStarted = true;
      state.sessionId = ev.session_id; state.init = initFacts(permissionMode, ev); // ADR 0021
      // S2 fix round 3 (review 2 should-fix): fix round 2 called checkSurface alone, ahead of the
      // version and mcp_servers checks, so a belay connection failure — whose real init lists no
      // mcp__belay__* tools at all, same as a worker's — was reported as "no mcp__belay__* tool is
      // listed" instead of the true cause. verifyClaudeReady (ready.cjs) is the whole Claude Code
      // branch of the gate, entirely synchronous, in its own fixed order (version, then mcp_servers,
      // then surface), called right here before the poll chain starts. There is no async gate left for
      // the Claude Code orchestrator: verifyReady's own `.then`/`.catch` are gone (nothing else used
      // them), and a turn ending before this line can no longer race it, because there is nothing left
      // to race — the whole check has already run by the time `pollOnce` is reached.
      const gate = verifyClaudeReady({ substrate: 'claude-code', tools: S.ORCHESTRATOR_TOOLS, permissionMode, ...PO.gateFields(passMode, spec, pass) }, ev); // ADR 0054: held to its list; pass: belay's own invariants only
      if (!gate.ok) {
        abortForReadyFailure(`the orchestrator's ready check failed: ${gate.reason}`);
        return;
      }
      state.readyVerified = true; require('./api-billing-note.cjs').noteOrchestratorSource(core, ev, (m) => streamFiles.stderr(`belay: ${m}\n`)); // opted in: its reported source is a fact on the run row
      state.readyMs = Date.now() - t0;
      state.surface = S.surfaceFields(gate.evidence); state.record = PO.record(passMode, ev, pass); // F4; pass: what the session had, for the run's receipt
      if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
      // 5b: the life-long poll chain starts here, synchronously: the ready event and the orchestrator's
      // own first turn end can arrive in the same stdout chunk, processed in the same synchronous pass
      // over its events, so a poll that only started after this handler returns would already find the
      // orchestrator idle. Starting it here means its first read begins before that turn end (later in
      // this same chunk) can set the orchestrator busy or idle.
      pollOnce();
      return;
    }
    if (ev.kind === 'bg_task') { bg.note(ev); return; }
    if (ev.kind === 'control_response') { hold.onControlResponse(ev); return; } // 6f amendment 3 decision 4.3
    if (ev.kind === 'turn_end') {
      state.turns += 1; PO.firstCall(state, ev); usage.onTurnEnd(ev); if (spec.budgetWake) spec.budgetWake.noteOrchestratorCost(usage.snapshot().orch_cost_usd); // a budgeted run counts the orchestrator's cost
      turnError.onTurnEnd(ev, state.turns);
      hold.onTurnEnd(ev); // 6f: lets an in-flight run-pause interrupt see the turn it ended

      // 5b-2: the parser now names exactly which write this turn answers, by the order of
      // `system/init` (parsers.cjs header) — `answers_write` — so the FIFO is keyed by that index,
      // not shifted blindly. `answers_write === null` is an uncorrelated (externally triggered) turn
      // and removes nothing; a real match removes that one entry and, when it named a wake, stamps
      // that wake's own record with when it was answered.
      if (ev.answers_write == null) state.externallyTriggeredTurns += 1;
      else PW.answer(state, ev.answers_write, Date.now() - t0, 'init-order');
      state.idle = true;
      // 5a-3: forget the previous idle period's busy set at every turn end, so a hold recorded there
      // is recorded again here even when the busy set is unchanged — a moment is scoped to one turn's
      // idle period, not to the whole run (ADR 0015's evidence table counts a hold at each turn end).
      holdRecorder.reset();
      if (pollHandle) { clearTimeout(pollHandle); pollHandle = null; }
      if (pollInFlight && (pollReadDone || !pollByTurnEnd) && state.skippedTurn == null) state.skippedTurn = state.turns;
      if (pollInFlight) pollAgain = true;
      pollOnce(true);
      return;
    }
    // A write the substrate reports completed, or (ADR 0023 decision 8) cancelled by an interrupt.
    if (ev.kind === 'write_done') {
      PW.answer(state, ev.answers_write, Date.now() - t0, ev.state === 'cancelled' ? 'command_lifecycle_cancelled' : 'command_lifecycle');
      return;
    }
    if (ev.kind === 'assistant_text' || ev.kind === 'tool_use') {
      // 5b: the poll chain now runs the run's whole life, not only while idle, so going busy again
      // no longer cancels it — a worker's wake still has to reach stdin while the orchestrator works.
      state.idle = false;
    }
  }

  child.stdout.on('data', (chunk) => {
    silence.noteChunk(chunk); // the run's own clock for the stream: output unless the chunk only acknowledges belay's own writes
    const { lines, events } = parser.pushChunk(chunk);
    for (const l of lines) { streamFiles.stream(l + '\n'); if (spec.budgetWake) spec.budgetWake.noteOrchestratorLine(l); } // the turn in flight, priced as it arrives (budget-guard.cjs)
    for (const ev of events) handleEvent(ev);
  });
  child.stderr.on('data', (chunk) => streamFiles.stderr(chunk));

  function orchestratorBlock() {
    return buildOrchestratorBlock({ child, state, model, argvHash, initFacts, usage: usage.snapshot() });
  }

  return new Promise((resolve) => {
    let settled = false;
    function settle() {
      if (settled) return;
      settled = true;
      clearTimers();
      streamFiles.close();
      expireStalePendingWrites(); budgetClose.flush(); for (const ev of require('./release-eval.cjs').drainHeld(state.evalSeen)) state.wakesSuppressed.push({ ...ev, reason: 'the run ended while this turn end was held for its release evaluation' }); // recorded either way
      const out = {
        orchestrator: orchestratorBlock(), ended_by: state.endedBy, holds: state.holds, polls: state.polls,
        wakes: state.wakes, wakes_suppressed: state.wakesSuppressed, wakes_expired: state.wakesExpired,
        wakes_held: hold.wakesHeld, pauses: hold.pauses, silence: silence.record(), stall: state.stallWatch ? state.stallWatch.record() : null, failed_turn: turnError.record(), ended_early: state.endedEarly || null, // ended_early: the orchestrator failed the run (failed_turn, exited or silent); 6f design item 2; ADR 0074 amendment 3
      };
      // ADR 0054 amendment 2: the caller ends what the shell left running once the run's own close is done (not part of the receipt).
      Object.defineProperty(out, 'endLeftovers', { value: () => leftovers.end() });
      bgNote.end().then(() => resolve(out)); // every end passes here, an orchestrator that exits by itself included: the row is clear before the caller's own close begins
    }

    // 5a-2: a spawn failure (the exe missing, a stale BELAY_CLAUDE_EXE) used to crash the whole
    // process with Node's unhandled-'error' dump, outside the promise belay.cjs catches, bypassing
    // even the dispatcher's own `belay run: <detail>` line. Settling directly here, without waiting
    // for an 'exit' event that will never come for a process that never started, and telling
    // `spawnedOk` below not to attempt `run.attach` for a child that was never really there.
    const spawnedOk = new Promise((res) => {
      child.once('spawn', () => res(true));
      child.once('error', (e) => {
        state.finishing = true;
        state.endedBy = `the orchestrator could not be spawned: ${e && e.message}`;
        state.exitCode = null;
        state.exitSignal = null;
        settle();
        res(false);
      });
    });

    child.once('exit', (code, signal) => {
      // Set first, unconditionally: a child that exits before onAttached or the ready timer have
      // even run must stop every later continuation below from mutating a receipt already resolved.
      state.finishing = true;
      state.exitCode = code;
      state.exitSignal = signal;
      if (state.endedBy) { settle(); return; }
      state.endedEarly = 'exited';
      state.endedBy = state.readyVerified
        ? 'the orchestrator exited on its own before any close condition was reached'
        : 'the orchestrator exited before a ready event verified the belay MCP server';
      // Its last lines can still be in the pipe when `exit` fires, and they hold the failed turn that says why it left: read them first, for at most a second.
      const drained = child.stdout.readableEnded ? Promise.resolve() : new Promise((r) => { child.stdout.once('end', r); setTimeout(r, 1000).unref(); });
      drained.then(() => { state.endedBy = turnError.reason('the orchestrator then exited on its own') || state.endedBy; settle(); });
    });
    child.once('exit', noteExit); // after the listener above: state is already settled by the time this runs

    (async () => {
      if (!(await spawnedOk)) return; // the 'error' listener above has already settled the run
      if (state.finishing) return; // the child already exited while the spawn confirmation was in flight

      // 5c item 4: a `belay stop` arriving earlier gets 'before-spawn'. 6f: `pause`/`resume`/`isPaused` join the hook.
      if (stopControl) {
        try {
          stopControl.attach({
            pid: child.pid, exited: getExitFacts, stop: stopForControl, spawnStartedAt: t0, // t0 is read before the spawn call
            pause: (by) => hold.pause(by), resume: (by, line) => hold.resume(by, line), isPaused: () => hold.isPaused(), adopt: (by) => hold.adopt(by),
            // 6f-2: lets a run pause/resume refuse a run that is finishing for any reason (run-pause.cjs:50)
            finishing: () => state.finishing, endedBy: () => state.endedBy,
          });
        } catch (e) { // ADR 0045 decision 4: the hook records the orchestrator in the spawn register; one no owner can recognise must not run
          if (state.finishing) return;
          state.finishing = true; state.endedBy = `the orchestrator could not be recorded, so it was ended before its first prompt: ${(e && e.message) || e}`;
          await killChild(); return;
        }
      }

      let attached;
      try { attached = await onAttached({ pid: child.pid }); }
      catch (e) { attached = { ok: false, error: (e && e.message) || String(e) }; }
      if (!attached || attached.ok !== true) {
        if (state.finishing) return; // already ending (e.g. the child died first)
        state.finishing = true;
        state.endedBy = `the run's attach write failed after this process became the store owner: ${(attached && attached.error) || 'attach refused'}`;
        await killChild();
        return; // the exit handler above resolves once the child actually exits
      }
      if (state.finishing) return; // the child already exited while attach was in flight

      if (interrupt) interrupt.arm({ stop: () => { closeThenKillOnDeadline('interrupted'); }, closing: () => state.finishing });
      else { sigintHandler = () => { closeThenKillOnDeadline('interrupted'); }; process.on('SIGINT', sigintHandler); }

      hold.begin(() => { // now, or at the resume of a run that is paused already (run-hold.cjs)
        readyTimer = setTimeout(() => {
          if (!state.readyVerified) {
            abortForReadyFailure(`no ready event arrived within startup_timeout_ms (${startupTimeoutMs} ms)`);
          }
        }, startupTimeoutMs);
        if (timeoutMs > 0) hold.armTimeout(timeoutMs);
        writeStdinLine(promptText, null); // the child died before it could take the prompt; the exit handler settles this
      });
    })();
  });
}

module.exports = { runOrchestrator, fwd };
