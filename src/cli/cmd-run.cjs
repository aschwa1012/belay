'use strict';
// cmd-run.cjs — CLI slice, mode W + becomes owner and control server. The contract is in
// src/cli/belay.cjs: run(ctx) -> { code, text, json }, never printing, never calling process.exit.
//
// Build step 5a spawns the headless orchestrator and holds its stdin; 5a-2 fixes the election,
// becomeOwner() before any write. 5a-3 closes what 5a-2
// left open: becomeOwner() held no referenced handle (a retry could empty the loop and exit 0 having
// written nothing); its rejection fell through with no receipt; a run.end/run.get/shutdownOwner
// failure after a clean loop return was silently discarded. Owns arg/spec parsing, data-dir
// resolution, opening the core, electing, calling src/run/orchestrator.cjs's loop, then ending the
// run and shutting the owner down. Never writes to the orchestrator's stdin itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const C = require('./config.cjs');
const L = require('../run/launch.cjs');
const { runOrchestrator } = require('../run/orchestrator.cjs');
const { runInteractiveOrchestrator, clearRunStart, makeConsole } = require('../run/orchestrator-interactive.cjs');
const RI = require('./run-interactive.cjs'); // ADR 0037: interactive mode's CLI helpers
const { createStopControl } = require('../run/stop.cjs');
const { createRunPauseControl } = require('../run/run-pause.cjs');
const { callWorkerAdapter, pauseBoundMs, resumeBoundMs } = require('./adapter-pipe.cjs');
const { closeRunWorkers, workersClosedBlock, finalizeCut } = require('./run-close.cjs');
const { createEmbedderGuard } = require('../run/embedder-guard.cjs');
const { beforeResume } = require('./run-before-resume.cjs');
const { liveRunRow, liveRunMessage, refuseReused } = require('./run-live-guard.cjs');
const { attachMemory, substituteLevers, stripMarkers, countReviewRounds } = require('./run-levers.cjs');
const fwd = (p) => String(p).split('\\').join('/');

// BELAY_FAKE_CORE (test-only): same confinement as src/mcp/belay-mcp.cjs's own use of it — resolved
// at module load, refused unless it names a fixture under this repo's tests/.
const REPO_TESTS = `${path.resolve(__dirname, '..', '..').split('\\').join('/')}/tests/`;
function resolveOpenCore() {
  const raw = process.env.BELAY_FAKE_CORE;
  if (!raw) return require('../core/index.cjs').openCore;
  const resolved = path.resolve(raw).split('\\').join('/');
  if (!resolved.startsWith(REPO_TESTS)) throw new Error(`BELAY_FAKE_CORE must name a fixture under ${REPO_TESTS}, got ${resolved}`);
  return require(resolved).openCore;
}
const openCore = resolveOpenCore();

function usageError(message) {
  return {
    code: 2,
    text: `belay run: ${message}\n\nusage: belay run [<spec.json>] [--interactive] [--continue <run-id>] [--effort <level>] [--allow-api-key] [--data <dir>] [--json]\n\n  ${require('./run-api-key.cjs').USAGE}\n`,
    json: { error: message },
  };
}

const { parseSpec } = require('./run-spec.cjs'); // the spec's keys and their checks
const { runCloseStages } = require('./run-close-stages.cjs'); // the scrubber and the archive reviewer, after the workers close and before run.end
const { memoryRunEnd } = require('./run-memory-end.cjs'); // ADR 0043 decision 2: the run-end memory jobs, after the adapter

const { renderText } = require('./run-render.cjs'); // the receipt's text form

const { parseEffort } = require('./run-args.cjs'); // the --effort flag
const START = require('./run-start-checks.cjs'); // the warm-up decision and the lapsed-run sweep

const { emptyOrchestratorBlock } = RI; // moved whole to run-interactive.cjs for this file's line budget

async function run(ctx) {
  const CO = require('./run-carry-on.cjs'), cont = CO.takeContinue(ctx.argv, ctx.cwd); // --continue [<run-id>]: a run that ended goes on
  const ak = require('./run-api-key.cjs').take(cont.rest), eff = parseEffort(ak.rest); // the user's own --allow-api-key is removed from the arguments first
  if (eff.error) return usageError(eff.error);
  const fl = RI.takeFlag(eff.rest);
  const found = C.discover(ctx.cwd);
  const priced = require('./prices-config.cjs').apply(found); // the project's own rates over the built-in table, for every estimate this run makes
  if (priced.error) return usageError(priced.error);
  const chosen = require('./run-default-spec.cjs').resolveSpec(fl.rest, fl.interactive, ctx.cwd, found);
  if (chosen.error) return usageError(chosen.error);
  const specPath = chosen.specPath;
  const parsed = parseSpec(specPath, ctx.cwd, { found, effort: eff.effort, defaultSpec: chosen.defaultSpec, interactive: !!fl.interactive, continueId: cont.id });
  if (parsed.error) return usageError(parsed.error);
  if (chosen.root && !ctx.json) process.stderr.write(specPath ? `belay: spec ${specPath}\n` : `belay: no spec: belay's defaults for ${chosen.root}\n`); // which one a bare --interactive used
  eff.effort = parsed.effort; // --effort, else the config's agents.orchestrator.effort; parsed.agentSettings names which
  const mode = fl.interactive ? 'interactive' : parsed.mode; // ADR 0037 decision 1: the flag wins over the spec key
  const BR = require('./run-brief.cjs');
  if (parsed.shippedOnly && mode !== 'interactive') return usageError('this headless run has no brief for the orchestrator to work from: the spec names neither "brief_file" nor "prompt_file"; add "brief_file" (the task, in a file), or start an interactive session with --interactive and type the brief yourself');
  const shipped = parsed.briefText !== null || parsed.shippedOnly; // belay's own template for this mode; with brief_file the brief is appended after the lever substitution, with neither key an interactive run's brief is typed
  if (shipped) {
    const t = BR.shippedTemplate(mode);
    parsed.promptFile = t.file; parsed.promptText = t.text;
  }
  const modeRefusal = RI.refusal(mode, parsed);
  if (modeRefusal) return usageError(modeRefusal);
  const dataDir = C.dataDirOf(found, ctx), FC = require('./first-commit.cjs');
  const repo = require('./repo-state.cjs').repoState(parsed.worktree); // a repository with no commit fails at the first worker tree: refuse before anything is created
  const first = () => FC.firstCommit({ dir: parsed.worktree, dataDir, cwd: ctx.cwd });
  if (repo.state === 'no_commit') return usageError(`${FC.noCommitMessage(first())} (${parsed.worktree})`);
  if (repo.state === 'no_git' && parsed.levers.policy_default) parsed.levers.warnings = [...(parsed.levers.warnings || []), `${FC.noGitMessage(first(), parsed.worktree)}, then start a new run. This run can research, but a task that builds will fail`]; // not refused: research works without git
  // ADR 0031: the counts say what the orchestrator was actually told; the receipt never claims a cap it was not.
  // An interactive run has no timeout (refused above), so its prompt is told none (L3).
  parsed.promptWarnings = shipped ? [] : require('./run-prompt-check.cjs').checkPrompt({ promptText: parsed.promptText, promptFile: parsed.promptFile, mode, levers: parsed.levers, timeoutMs: parsed.timeout_ms }); // a stale copy of the template: a warning, never a refusal
  const orchestratorSurface = require('../run/pass-orchestrator.cjs').modeFor(parsed.agentDefaults || null); // the same read the launch makes: it decides whether the prompt mentions auto memory
  const sub = mode === 'interactive'
    ? substituteLevers(parsed.promptText, parsed.levers, 0, { mode: 'interactive', orchestratorSurface })
    : substituteLevers(parsed.promptText, parsed.levers, parsed.timeout_ms, { startedAt: Date.now(), orchestratorSurface }); // the rule's start and deadline; rendered at launch, so a little before the run's own clock starts
  parsed.promptMarker = require('./run-prompt-check.cjs').markerVersion(parsed.promptText); // ADR 0082: the copy's version, read before the markers are stripped
  const noWakes = require('../run/hooks-off.cjs').promptSection({ defaults: parsed.agentDefaults, dir: parsed.worktree, interactive: mode === 'interactive' }); // the user switched all hooks off: the orchestrator is told no wake will come
  const template = `${stripMarkers(sub.text)}${noWakes && `\n\n${noWakes}\n`}`; // the header markers were read above; the orchestrator is not shown them
  parsed.promptText = parsed.briefText !== null ? BR.appendBrief(template, parsed.briefText) : template;
  parsed.levers.substituted = sub.substituted;
  const ce = mode === 'interactive' ? makeConsole() : null; // decision 6: the close can see a SIGHUP that arrives during it
  require('../run/exe-discovery.cjs').exportConfigured(found, C.effective); // config claude_exe/codex_exe reach every child
  const passError = require('./pass-env.cjs').exportFrom(found); // the variables the user lets agents, checks and git hooks have
  if (passError) return usageError(passError);
  const apiKey = require('./run-api-key.cjs').begin(ak, found, { json: ctx.json }); // the user's opt-in to API-key billing (flag or own variable, never a file): decided, said once on stderr, and the environment the children inherit set to match
  if (apiKey.error) return usageError(apiKey.error);
  // The orchestrator is always Claude Code: a missing executable exits 1 (a host prerequisite, like the embedder) before any file is created.
  try { require('../run/exe-discovery.cjs').exeFor('claude'); } catch (e) { return { code: 1, text: `belay run: ${e.message}\n`, json: { error: e.message } }; }
  if (parsed.levers.memory_project && !ctx.json) process.stderr.write(`belay: notes project ${parsed.levers.memory_project.name} (derived from ${parsed.levers.memory_project.source}); set memory.project to change it
`); // the run's own choice of name, said once
  if (parsed.levers.memory_notice && !ctx.json) process.stderr.write(`${require('../core/memory-notice.cjs').noticeLines(parsed.levers.memory_notice, 'belay: ').join('\n')}\n`); // once, before anything launches; under --json stderr carries failure receipts, so the notice stays out of it
  if (parsed.levers.warnings && !ctx.json) process.stderr.write(parsed.levers.warnings.map((w) => `belay: warning: ${w}\n`).join('')); // removed run keys and config names no run reads, ignored
  if (parsed.levers.memory_warnings && !ctx.json) process.stderr.write(parsed.levers.memory_warnings.map((w) => `belay: warning: ${w}\n`).join('')); // removed keys, ignored; under --json the receipt's levers carry them
  if (parsed.promptWarnings.length && !ctx.json) process.stderr.write(`${parsed.promptWarnings.map((w) => `belay: warning: ${w.message}`).join('\n')}\n`); // once; under --json the receipt's prompt_warnings carries it
  const orchestratorDir = parsed.orchestratorDirRaw || fwd(path.join(os.tmpdir(), 'belay-run', parsed.runId));
  if (orchestratorDir === dataDir || orchestratorDir.startsWith(`${dataDir}/`)) {
    return usageError(`orchestrator_dir ${orchestratorDir} must not be inside the data dir ${dataDir} (api.md §1)`);
  }

  const noRun = CO.refuseEarly({ flag: cont, runIdGiven: parsed.runIdGiven, dataDir });
  if (noRun) return usageError(noRun);
  // Mode W: the data dir is created here, once every usage error above has already returned.
  FC.makeDataDir(dataDir, found, ctx);

  const t0 = Date.now();
  const DT = require('../run/drive-tmp.cjs');
  const driveTmpStart = DT.snapshot(DT.folder()); // the drive-root tmp, listed now and again at the end: a record, never a gate
  // 5c design item 5: `stopControl` is a `let` bound only after openCore, so the arrow below is late-bound: no owner exists until
  // the election, so no control can arrive before it is assigned.
  // ADR 0023 amendment 3 decision 4: `runPauseControl` (run-pause.cjs) joins it, registered as `run.pause`/`run.resume`. `hookBox` is the
  // one `{ pid, exited, stop, pause, resume }` object orchestrator.cjs attaches once the child is spawned; the `attach` handed to `runOrchestrator` fans out to both.
  let stopControl, runPauseControl, guard, budget;
  const hookBox = {};
  // The headless orchestrator is recorded in the machine-wide spawn register, so another store's owner refuses its descendants too.
  // A register that cannot be written throws: the orchestrator runner ends the child before its first prompt (a launch that fails open
  // would leave other stores taking its descendants for operators).
  const runWire = require('../run/register-orchestrator.cjs').wireRun({ hookBox, dataDir, interactive: !!ce });
  const core = await openCore({
    dataDir, caller: { role: 'operator', run_id: parsed.runId, pid: process.pid },
    ownerOpts: {
      // ADR 0045 decisions 4 and 7: this process spawns everything that writes in the run, so its owner serves bound callers. An
      // unkeyed request is anonymous (reads) or refused; the operator's CLI is vouched for by its process on the loopback port. The
      // headless orchestrator is a model with Bash, so a process that descends from it is not the operator; the interactive one is
      // the human's own session (its plugin runs the CLI), so it is not listed. Where the peer cannot be examined the owner stays claimed.
      mode: require('../core/operator-check.cjs').SUPPORTED ? 'bound' : 'claimed',
      longLived: true, // it serves the whole run, so it may start the snapshot probe a merge's owner_boot reads (ADR 0053 amendment 2)
      spawnedProcesses: () => runWire.spawned(),
      controls: {
        'run.stop': (params) => stopControl.handle(params),
        // ADR 0023 amendment 5: an interactive run registers them too; its pause parks the workers and leaves the session alone
        'run.pause': (params) => runPauseControl.pause(params), 'run.resume': (params) => runPauseControl.resume(params),
      },
      onEmbedderFailure: (ev) => guard.onFailure(ev),
      gateOnPause: !ce, onUsageRecorded: (row) => budget.onUsage(row), onTaskBudget: (t) => budget.onTaskBudget(t), // run and task budgets (budget-guard.cjs): inert with no limit
      // read by memory.embedQuery and the owner's engine at each call, so the run manager knows what a failure means, and an
      // operator's choice at a resume (belay resume --embedder keyword|off) takes effect at once
      embedderMode: () => guard.mode(), memoryOff: () => guard.memoryOff(), runEnding: () => !!guard.fatal(),
    },
  });
  stopControl = createStopControl({
    runId: parsed.runId, core, closeGraceMs: parsed.close_grace_ms,
    pauseSettled: () => runPauseControl.settled(),
  });
  const PL = require('./run-paused-line.cjs'), givenDir = ctx.dataDirGiven ? dataDir : null;
  const say = ce || ctx.json ? undefined : (line) => RI.printer(ctx)(`${line}\n`);
  runPauseControl = createRunPauseControl({
    runId: parsed.runId, core, hook: hookBox, stopInFlight: () => stopControl.stopping(), interactive: !!ce, afterResume: () => budget.recheck(),
    onLeft: say && ((id, why) => say(PL.leftLine(id, why))), onStillPaused: say && ((id, by) => say(PL.stillPausedLine(id, by, givenDir))),
    onPaused: say && ((by) => core.status.get({}).then((s) => s.run.budget || null).catch(() => undefined).then((budget) => say(PL.pausedLine({ runId: parsed.runId, by, dataDir: givenDir, budget })))), // a pause waits for the user, so the window says so; an interactive run's console is Claude Code's own screen
    beforeResume: (row, params) => beforeResume({ core, budget, guard }, row, params), // a budget or an embedder pause is checked first; `budget` and `guard` are bound below
    pauseWorker: (workerId, caller, reason) => callWorkerAdapter(core, dataDir, {
      workerId, method: 'worker.pause', params: { worker_id: workerId, caller, ...(reason ? { reason } : {}) }, boundMs: pauseBoundMs(),
    }),
    resumeWorker: (workerId, caller) => callWorkerAdapter(core, dataDir, {
      workerId, method: 'worker.resume', params: { worker_id: workerId, caller, with_run: true }, boundMs: resumeBoundMs(),
    }),
  });
  const opCaller = { role: 'operator', run_id: parsed.runId, pid: process.pid };
  const stopRun = (why) => stopControl.handle({ run_id: parsed.runId, caller: opCaller }, why);
  const memOff = START.applyMemoryOff(parsed.levers); // a run with memory off needs no embedder
  guard = createEmbedderGuard({
    mode: parsed.levers.on_embedder_failure, stopRun, interactive: !!ce, // an interactive run is never ended by an embedder failure: it pauses (ADR 0034 amendment 2)
    pauseRun: (why) => runPauseControl.pause({ run_id: parsed.runId, caller: opCaller }, why),
  });
  budget = require('../run/budget-guard.cjs').createBudgetGuard({ awaitAttach: true, dataDir, core, runId: parsed.runId, runLimit: parsed.levers.budget_usd || null, source: parsed.levers.budget_source || null, countInFlight: parsed.levers.budget_counts_in_flight === true, interactive: !!ce, orchestratorEstimate: ce ? require('./run-orch-cost.cjs').createEstimator({ core, runId: parsed.runId, orchestratorDir }) : null, warn: ctx.json ? null : (m) => process.stderr.write(m), pauseRun: (why) => runPauseControl.pause({ run_id: parsed.runId, caller: opCaller }, why) });
  if (ce && ctx.interactiveDeps && ctx.interactiveDeps.onGuard) ctx.interactiveDeps.onGuard(guard); // test seam
  const attachHook = { attach: (h) => { stopControl.attach(h); runWire.attach(h); } };

  // Step 2 (5a-2 design): elect before any write, any file under orchestrator_dir, or any process
  // spawned. A refusal here has made no write of any kind.
  //
  // 5a-3 item 1 (blocking): Client.connect's retry sleep is unref'd (src/core/client.cjs:17), and at
  // this point the process holds no other referenced handle. On a retry the event loop could empty
  // mid-`await` and the process would exit 0 having written nothing. This referenced no-op interval
  // spans the call so the process cannot exit while the election is still deciding.
  const electionKeepAlive = setInterval(() => {}, 1000);
  let became = null;
  let electionError = null;
  try { became = await core.becomeOwner(); }
  catch (e) { electionError = e; }
  finally { clearInterval(electionKeepAlive); }

  // 5a-3 item 2 (should-fix): a rejection here (the store itself unopenable, not a live-owner
  // refusal) used to fall through to belay.cjs's one-line catch with no receipt at all.
  const refusal = (endedBy, ownerPid, establishedBy) => ({
    run_id: parsed.runId, mode, data_dir: dataDir, spec_path: specPath, orchestrator_dir: orchestratorDir,
    orchestrator: emptyOrchestratorBlock(),
    store: { owner_pid: ownerPid, attach: null, ended: null, shutdown: null, established_by: establishedBy },
    ended_by: endedBy, holds: [], polls: 0, wakes: [], wakes_suppressed: [], wakes_expired: [],
    wakes_held: [], pauses: [], stop: null, workers_closed: null,
    levers: parsed.levers, prompt_warnings: parsed.promptWarnings, agent_settings: parsed.agentSettings, embedder: null, embedder_failures: [], review_rounds: null, review_rounds_reason: 'the run never started', ms: Date.now() - t0, receipt_path: null,
  });
  if (electionError) {
    await core.close().catch(() => {});
    const endedBy = `the election failed: ${electionError.code || 'E_UNKNOWN'}: ${electionError.message || String(electionError)}`;
    const receipt = refusal(endedBy, null, endedBy);
    return { code: 1, text: renderText(receipt), json: receipt };
  }
  if (!became.owner) {
    await core.close();
    const endedBy = `this process did not become the store owner for the run, so it refuses to hold the orchestrator: pid ${became.pid} already holds it; wait until it finishes, or if it is another run stop it with belay stop <run-id>, then start this run again`;
    const receipt = refusal(endedBy, became.pid, became.established_by);
    return { code: 1, text: renderText(receipt), json: receipt };
  }
  const liveRun = await liveRunRow(core);
  if (liveRun) { // see run-live-guard.cjs
    const sd = await core.shutdownOwner().catch((e) => ({ error: (e && e.message) || String(e) }));
    const receipt = refusal(liveRunMessage(parsed.runId, liveRun), process.pid, 'run.get showed an unended run with a live adapter');
    Object.assign(receipt.store, { shutdown: sd });
    return { code: 1, text: renderText(receipt), json: receipt };
  }
  const reuse = await refuseReused({ core, runId: parsed.runId, cont: cont.given, refusal, renderText }) // an ended run, or one with tasks, is carried on only with --continue
    || await CO.refuse({ core, flag: cont, runId: parsed.runId, projectDir: found.found ? found.dir : C.writeDirOf(ctx.cwd), limit: parsed.levers.budget_usd || null, refusal, renderText });
  if (reuse) return reuse;
  // the embedder is warmed (or, with memory off, not) before anything is spawned; run-start-checks.cjs
  const { warm, refused } = await START.warmAtStart({ core, guard, memOff, refusal, renderText });
  if (refused) return refused;
  const endedAtStart = await START.recordLapsed({ core, ctx }); // earlier runs whose processes are gone
  const oldScratch = await START.oldScratch({ core, ctx, dataDir, runId: parsed.runId, levers: parsed.levers }); // the reviewers' scratch ended runs left

  // The trees a crash or a power-off left behind: runs proven dead have theirs removed by the close's own rules, before any worker exists.
  // Bounded, never fails the start; what it did is in the receipt and printed (run-dead-trees.cjs).
  const deadTrees = await require('./run-dead-trees.cjs').sweepDead({ core, runId: parsed.runId, keep: parsed.levers.keep_task_worktrees === true, landedOn: parsed.landedOn, print: ctx.json ? null : RI.printer(ctx), deps: process.env.BELAY_TEST_MODE === '1' ? ctx.deadTreesDeps : undefined });
  if (!ctx.json) for (const l of require('./run-dead-trees.cjs').lines(deadTrees)) RI.printer(ctx)(`${l}
`);

  // Step 5 (5a-2 design): run.attach is an in-process write by the owner; it cannot land on another
  // owner. `attachRow` stays null only if the write itself rejects.
  let attachRow = null;
  let routingPin = null; // the retrieval routing the run was pinned with (run-routing.cjs), or null when it pinned nothing
  const RID = require('./run-identity.cjs').createRunIdentity(process.pid);
  // The main checkout's HEAD, fixed before the orchestrator (or any worker) exists; a spawn only reads it, and with none a reviewer's
  // spawn names why it copied nothing (silent here: a run outside a git repository has no reviews). Not inside onAttached: its git
  // calls there would delay the attach past an early startup timeout, which then ends a run that has no attached row.
  const projectDirNow = found.found ? found.dir : C.writeDirOf(ctx.cwd);
  const WSF = require('../run/worker-surface.cjs');
  require('../run/run-instructions.cjs').fixRunInstructions({ dataDir, runId: parsed.runId, projectDir: projectDirNow, orchestratorPass: WSF.forType(parsed.agentDefaults, 'orchestrator') === 'pass', workersPass: WSF.anyPass(parsed.agentDefaults) }); // the project's CLAUDE.md and CLAUDE.local.md as on disk now, frozen for the run's locked Claude Code agents and its reviewers; for the other pass-mode agents Claude Code loads the files itself
  const uncommitted = !ctx.json && ['coder', 'tester', null].some((t) => WSF.forType(parsed.agentDefaults, t) === 'pass') ? await require('../core/claude-files.cjs').uncommittedLine(projectDirNow) : null; // a locked agent loads none of these files from its tree, so it is not told
  const hooksOff = ctx.json ? null : await require('../run/hooks-off.cjs').startLine({ defaults: parsed.agentDefaults, dir: parsed.worktree || projectDirNow, interactive: mode === 'interactive' });
  const limits = require('../run/agent-defaults.cjs').lostLimitsLine(parsed.agentDefaults); // said with --json too, on stderr: a limit the user set never stops applying without a word
  if (limits && ctx.json) process.stderr.write(`${limits}\n`);
  const heldBack = ctx.json ? [] : await require('./pass-env.cjs').startLines({ defaults: parsed.agentDefaults, dir: parsed.worktree || projectDirNow });
  for (const l of [uncommitted, hooksOff, ctx.json ? null : limits, ...heldBack]) if (l) RI.printer(ctx)(`${l}\n`);
  await require('../run/trusted-instructions.cjs').fixAnchor({ dataDir, runId: parsed.runId, projectDir: projectDirNow });
  const carried = await CO.prepare({ core, runId: parsed.runId, promptText: parsed.promptText, orchestratorDir }); // what an earlier life of this run left, told to the new orchestrator; the prompt as it is for a new run
  const harness = await require('./run-harness-facts.cjs').collect({ promptText: carried.promptText, marker: parsed.promptMarker }); // ADR 0082: once, here, so the attach waits on no git call
  async function onAttached({ pid }) {
    try {
      clearRunStart(orchestratorDir); // before this launch's attach: no marker of an earlier life of this run id survives
      RID.watchOrchestrator(pid); // ADR 0039: run-identity.cjs; the attach never waits on a snapshot
      attachRow = await core.run.attach({ adapter_pid: process.pid, adapter_pid_created: await RID.ownNow(), orchestrator_pid: pid, orch_effort_requested: eff.effort, max_fix_rounds: parsed.levers.max_fix_rounds, max_follow_ups: parsed.levers.max_follow_ups, max_conflict_rounds: parsed.levers.max_conflict_rounds, fix_hard_cap: parsed.levers.fix_hard_cap, fix_hard_cap_source: parsed.levers.fix_hard_cap_source, max_parallel_evaluations: parsed.levers.max_parallel_evaluations === undefined ? null : parsed.levers.max_parallel_evaluations, max_parallel_builds: parsed.levers.max_parallel_builds === undefined ? null : parsed.levers.max_parallel_builds, silent_after_ms: parsed.levers.silent_after_ms === undefined ? null : parsed.levers.silent_after_ms, allow_commit_attribution: parsed.levers.allow_commit_attribution === true ? true : null, merge_into: parsed.levers.merge_into === undefined ? null : parsed.levers.merge_into, cross_run_merge: parsed.levers.cross_run_merge === true ? true : null, ...(parsed.levers.merge_checks !== undefined ? { merge_checks: parsed.levers.merge_checks, merge_checks_locked: parsed.levers.merge_checks_locked === true } : {}), run_mode: mode, budget_usd: parsed.levers.budget_usd || null, policy_default: parsed.levers.policy_default || null, project_dir: found.found ? found.dir : C.writeDirOf(ctx.cwd), embedder_mode: parsed.levers.on_embedder_failure, harness, ...attachMemory(parsed.levers) });
      await budget.loadAttach(attachRow.run); await require('./run-api-key.cjs').record(core, apiKey, !!ce); for (const w of attachRow.warnings || []) process.stderr.write("belay run: warning: " + w + String.fromCharCode(10));
      // ADR 0050: the routing is resolved once, here, before the orchestrator's first prompt (a heavy backlog is drained or fallen back from first).
      try {
        routingPin = await require('./run-routing.cjs').pinAtStart(core, { levers: parsed.levers, write: ctx.json ? null : (m) => process.stderr.write(m) }); // as the memory notice: under --json stderr carries failure receipts, so the progress goes into the receipt's retrieval block instead
      } catch (e) { return { ok: false, stage: 'pin', error: (e && e.message) || String(e) }; } // the attach landed; the pin is what failed
      runPauseControl.adopt(attachRow.run); // the last step, with nothing awaited after it: a pause an earlier process of this run died under is held from here
      if (carried.parks) runPauseControl.bringBack(carried.parks, opCaller).catch((e) => process.stderr.write(`belay run: warning: the workers parked when the run ended could not be read: ${(e && e.message) || e}\n`));
      return { ok: true, attach: attachRow };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  // Everything from here to shutdownOwner() runs inside a `finally`, unconditionally, and every step is caught (5a-2): a throw becomes
  // `crashedBy` and a full receipt, exit 1. `postFailure` is a run.end/run.get/shutdownOwner failure AFTER a clean run (5a-3 item 2),
  // chained onto `partial.ended_by` rather than replacing it, and it always forces exit 1.
  const chain = (prev, what, msg) => (prev ? `${prev}; then ${what}: ${msg}` : `${what}: ${msg}`);
  let partial = null;
  let crashedBy = null;
  let postFailure = null;
  let endedRow = null;
  let gotRun = null;
  let shutdown = null, reviewWait = null, mergesEnd = null;
  let stopReceipt = null;
  let closed = null;
  let memoryEnd = null, treesClosed = null, taskChecks = null, workerTemp = null;
  let closeStages = null;
  let leftovers = null; // ADR 0054 amendment 2: what the orchestrator's shell left running, and what was done about it
  let reviewRounds = { value: null, reason: 'the run was never attached, so no tasks were read' };
  // ADR 0039 follow-up: one worker close (ADR 0029); a fast close runs it inside the loop, before the gate collect.
  const intr = ce ? null : require('../run/run-interrupt.cjs').createInterrupt({ runId: parsed.runId, say, ...((process.env.BELAY_TEST_MODE === '1' && ctx.interruptDeps) || {}) }); // a headless run's Ctrl-C, until run.json is written
  const fastClose = RI.fastOf(ce) || intr;
  const workerClose = RI.onceClose(ce, () => ((ctx.interactiveDeps && ctx.interactiveDeps.closeRunWorkers) || closeRunWorkers)({ core, runId: parsed.runId, graceMs: parsed.close_grace_ms, fast: fastClose, orchestrator: () => RID.orchestratorRef() }), () => !!attachRow);
  try {
    try {
      partial = await (ce ? runInteractiveOrchestrator : runOrchestrator)({
        core, runId: parsed.runId, dataDir,
        spec: {
          worktree: parsed.worktree, promptText: carried.promptText, orchestratorDir,
          model: parsed.model, allowedTools: parsed.allowedTools, effort: eff.effort, agentDefaults: parsed.agentDefaults,
          startupTimeoutMs: parsed.startup_timeout_ms, timeoutMs: parsed.timeout_ms,
          mcpToolTimeoutMs: parsed.mcp_tool_timeout_ms, pollMs: parsed.poll_ms, silentAfterMs: parsed.levers.silent_after_ms, // silentAfterMs: undefined unless the spec set it (orchestrator-silence.cjs: five minutes)
          closeGraceMs: parsed.close_grace_ms, stopIdleOnDone: !!parsed.levers.stop_idle_on_done, permissionPrompt: !!parsed.levers.permission_prompt, allowCommitAttribution: !!parsed.levers.allow_commit_attribution, // ADR 0058; ADR 0020
          interactiveSurfaceMs: parsed.interactive_surface_ms, fullscreen: parsed.fullscreen,
          policy: !!parsed.levers.policy_default, // the run's plan arms the policy watcher from the start: a plan-first run's first step is a build, before any turn end
          notes: !!(parsed.levers.memory_levers && parsed.levers.memory_levers.notes), // wave 4: the refuted-note wake reads receipts only for a notes run
          budgetWake: budget, // the budget pause's own wake, written past the run's hold; the headless orchestrator's cost feeds the guard
        },
        onAttached, stopControl: attachHook, console: ce, interrupt: intr, print: RI.printer(ctx), deps: ctx.interactiveDeps,
        wakeRelease: ce ? () => runPauseControl.takeResume() : undefined,
        wakeHeld: ce ? () => runPauseControl.isPaused() : undefined, // ADR 0037 amendment 5 decision 6: a run pause holds the wakes
      });
    } catch (e) {
      crashedBy = `belay run crashed before the orchestrator loop returned: ${(e && e.message) || String(e)}`;
    }

    if (intr) intr.orchestratorGone(); // also when the loop threw: from here Ctrl-C belongs to the close
    if (intr) await require('./run-early-receipt.cjs').write({ core, runId: parsed.runId, dir: orchestratorDir, facts: { mode, data_dir: dataDir, spec_path: specPath, orchestrator_dir: orchestratorDir, levers: parsed.levers }, partial, crashedBy, attachRow, interrupt: intr });
    // 5c design item 5: wait for any in-flight `belay stop`'s worker phase and flushed reply before
    // this process stops being the owner. Resolves at once (with null) when no stop was ever requested.
    // Decision 6 (L9): once a SIGHUP is recorded every wait below is cut to the time left, in this order:
    // the kills, run.end, the owner shutdown, run.json. Headless (no console) awaits plainly.
    const late = (m) => { postFailure = chain(postFailure, 'fast close', m); };
    stopReceipt = await RI.within(ce, stopControl.settled(), 'the stop', null, late);
    RI.applyConsole(partial, ce);
    await RI.within(ce, budget.settled(), "the budget guard's pending check", undefined, late);
    await RI.within(ce, guard.settled(), "the embedder guard's pending stop", undefined, late); // ADR 0034: a failure's stop still in flight is part of the receipt

    // Step 9 (5a-2 design): run.end only when an attach landed a row; then run.get(), taking the
    // ended block from the row it returns. Each write is caught on its own.
    if (attachRow) {
      // ADR 0029 decisions 3 and 4: the orchestrator's adapter is waited for, and any worker still alive is
      // stopped by its exact pid, before run.end closes the rows. A failure here is named, never fatal to
      // the end itself; a pid still alive after its kill forces exit 1.
      const failClose = (msg) => {
        if (partial) postFailure = chain(postFailure, 'worker close', msg);
        else crashedBy = chain(crashedBy, 'worker close', msg);
      };
      if (say && !intr.pressed()) say('belay: closing the workers');
      try {
        closed = await RI.within(ce, workerClose(), "the run's worker close", null, failClose); // interactiveDeps.closeRunWorkers: the test seam
        if (!closed && fastClose) closed = finalizeCut(fastClose.progress); // a cut close still names every worker it did not stop (ADR 0048 decision 4)
        if (closed && closed.errors.length) {
          failClose(`could not look at the run's workers, so none was waited for or stopped: ${closed.errors.join('; ')}`);
        }
        if (closed && closed.still_alive.length) {
          failClose(closed.still_alive.map((w) => `worker ${w.worker_id} pid ${w.pid} is still alive after its kill${w.manual ? ` (${w.manual})` : ''}`).join(', '));
        }
      } catch (e) { failClose((e && e.message) || String(e)); }
      mergesEnd = require('./run-merge-end.cjs').endMerges({ core, say: ctx.json ? undefined : (m) => RI.printer(ctx)(`${m}\n`) }); // a merge's checks end with the run
      await RI.within(ce, mergesEnd, 'the end of a merge', null, () => {}); // a console that is closing keeps its time for run.end; the wait before the owner's shutdown takes what is left
      // ADR 0054 amendment 2: only now, with the adapter waited for and the workers closed, is what the orchestrator's shell left running ended.
      if (partial && typeof partial.endLeftovers === 'function') {
        try { leftovers = await partial.endLeftovers(); if (leftovers.refused.length) failClose(`could not end ${leftovers.refused.map((r) => r.pid).join(', ')} left by the orchestrator's shell: ${leftovers.refused[0].detail}`); }
        catch (e) { failClose(`the orchestrator's shell leftovers: ${(e && e.message) || e}`); }
      }
      RI.applyConsole(partial, ce); // a SIGHUP during the close
      // Ctrl-C (SIGINT, SIGBREAK on Windows) during the stages is a console close: no stage spawns, a running child is killed by its exact pid.
      let interrupted = false;
      const onInterrupt = () => { interrupted = true; };
      for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, onInterrupt);
      try { closeStages = await runCloseStages({ core, runId: parsed.runId, levers: parsed.levers, dataDir, worktree: parsed.worktree, goal: parsed.promptText, ce, late, stages: ctx.closeStagesModule, deps: ctx.closeStagesDeps, log: (m) => RI.printer(ctx)(`${m}\n`), interrupted: () => interrupted || !!(intr && intr.requested()) });
        const survivors = [...['scrub', 'review'].map((k) => closeStages && closeStages[k] && closeStages[k].survivor), ...((closeStages && closeStages.survivors) || [])].filter(Boolean);
        for (const r of (closeStages && closeStages.refused) || []) RI.printer(ctx)(`a recorded run-close child (pid ${r.pid}) was not killed: ${r.detail}
`); // not ours: the pid is another process, so not a survivor
        if (survivors.length) failClose(`a run-close stage child (pid ${survivors.join(', ')}) is still alive after its kill`); } catch (e) { closeStages = { error: (e && e.message) || String(e) }; } finally { for (const sig of ['SIGINT', 'SIGBREAK']) process.off(sig, onInterrupt); } // never the run's failure
      const er = await RI.endRun({
        core, ce, runId: parsed.runId, exitReason: partial ? partial.ended_by : crashedBy, usage: partial ? partial.orchestrator.usage : null, treeKill: partial ? partial.orchestrator.kill : null,
        reviewRounds, countReviewRounds, late,
      });
      ({ reviewRounds, endedRow, gotRun } = er);
      if (intr && closed && !closed.still_alive.length) intr.done('workers');
      if (intr && endedRow) intr.done('end');
      for (const x of er.errors) { // a failed write after a returned loop is chained, never the cause; without a loop it is the crash
        if (partial) postFailure = chain(postFailure, x.what, x.msg);
        else if (!crashedBy) crashedBy = `belay run crashed while ending the run: ${x.msg}`;
      }
      // The adapter has closed and run.end has settled the rows; this process still owns the store.
      memoryEnd = await memoryRunEnd({ core, runId: parsed.runId, levers: parsed.levers, ce, late: (m) => { postFailure = chain(postFailure, 'fast close', m); } }); treesClosed = await require('./run-trees.cjs').closeTrees({ core, runId: parsed.runId, keep: parsed.levers.keep_task_worktrees === true, landedOn: parsed.landedOn, endedRow, closed, ce, late, interrupt: intr, say: ctx.json ? undefined : (m) => RI.printer(ctx)(`${m}\n`), deps: process.env.BELAY_TEST_MODE === '1' ? ctx.treesDeps : undefined }); taskChecks = await require('./run-checks.cjs').collect({ core, runId: parsed.runId, startedAt: gotRun && gotRun.run ? gotRun.run.started_at : null }); // ADR 0065: the clean task trees, before the review wait; ADR 0069: each task's checks
      if (intr && treesClosed && !treesClosed.skipped && !treesClosed.error) intr.done('trees');
      workerTemp = await require('./run-temp.cjs').closeTemp({ core, runId: parsed.runId, dataDir, endedRow, closed, ce, interrupt: intr, say: ctx.json ? null : (m) => RI.printer(ctx)(`${m}\n`) }); // the workers' temp folders, those of an earlier process of this run included
    }
  } finally {
    // shutdownOwner() on every path this far, because becomeOwner's owner: true still stands.
    // owner.lock must be gone on every one of those. A failure here is named in store.shutdown.
    //
    // 5a-4 item 2: this used to also reach into the owner's undocumented internals directly and
    // release owner.lock itself when shutdownOwner() rejected — the only way api.md §1 and CLAUDE.md's
    // layout permit an owner to be stopped is this one call, so that guarantee now lives inside
    // Owner.stop() itself (src/core/owner.cjs, item 1): it finishes clearing timers, destroying
    // connections, closing the server and releasing the lock even when the store fails to close, and
    // rethrows only once all of that is done. Nothing else is needed here.
    // ADR 0052: an archive review attached to this owner (the panel's button during the run) is waited for first; Ctrl-C or a console close cuts it.
    try { reviewWait = await require('./run-review-wait.cjs').waitForReviews({ core, fast: fastClose, ...((process.env.BELAY_TEST_MODE === '1' && ctx.reviewWaitDeps) || {}) }); } catch (e) { reviewWait = { outcome: 'error', error: (e && e.message) || String(e) }; }
    try {
      await RI.within(ce, mergesEnd, 'the end of a merge', null, () => {}, RI.END_RESERVE_MS);
      shutdown = await RI.within(ce, core.shutdownOwner(), 'the owner shutdown', { error: 'cut by the fast close deadline' }, (m) => { postFailure = chain(postFailure, 'fast close', m); }, RI.SHUTDOWN_RESERVE_MS);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      shutdown = { error: msg };
      if (partial) postFailure = chain(postFailure, 'shutdownOwner', msg);
      else if (!crashedBy) crashedBy = `belay run crashed while shutting down the owner: ${msg}`;
    }
  }
  RI.applyConsole(partial, ce); // a SIGHUP during the owner shutdown still counts; the handlers stay until run.json is written

  const endedBlock = gotRun && gotRun.run
    ? { epoch: gotRun.run.epoch, ended_at: gotRun.run.ended_at, exit_reason: gotRun.run.exit_reason }
    : (endedRow ? { epoch: endedRow.epoch, ended_at: endedRow.ended_at, exit_reason: endedRow.exit_reason } : null);
  const storeBlock = {
    owner_pid: process.pid,
    attach: attachRow ? { epoch: attachRow.epoch, reattached: attachRow.reattached, ...(attachRow.warnings ? { warnings: attachRow.warnings } : {}) } : null,
    ended: endedBlock,
    ...(reviewWait ? { review_wait: reviewWait } : {}),
    shutdown,
  };
  const orchestratorBlock = partial ? partial.orchestrator : emptyOrchestratorBlock();
  const endedBy = partial
    ? (postFailure ? `${partial.ended_by}; then ${postFailure}` : partial.ended_by)
    : crashedBy;
  const holds = partial ? partial.holds : [];
  const polls = partial ? partial.polls : 0;
  const wakes = (partial ? partial.wakes : []).slice().sort((a, b) => a.at_ms - b.at_ms);
  const wakesSuppressed = partial ? partial.wakes_suppressed : [];
  const wakesExpired = partial ? partial.wakes_expired : []; // 5b fix round, finding 2
  // Fix round (6f finding 4): runOrchestrator already returns these (orchestrator.cjs's own `settle`);
  // this receipt was dropping them on the floor, losing what a run pause held and every pause's interrupt.
  const wakesHeld = partial ? partial.wakes_held : [];
  const pauses = partial ? partial.pauses : [];
  // Code 0 only when the run finished (no crash), the stdin-close rule ended it, the child's exit
  // code was 0, the close bound never had to kill it, and nothing after a clean return failed.
  const code = partial
    && !postFailure
    && RI.endedCleanly(mode, partial, closed)
    && partial.orchestrator.exit_code === 0
    && !partial.orchestrator.killed_after_close
    && !guard.fatal() ? 0 : 1; // ADR 0034: a run ended by an embedder failure it could not survive is never a clean exit

  // Index-query embeds that hit their bound (memory.embedQuery's `embed_bound` events): not failures of the model, so not in
  // embedder_failures, but a slow embedder the operator should see at run level.
  let embedBounds = null;
  try { embedBounds = ((await core.memory.events({ run_id: parsed.runId, kinds: ['embed_bound'], limit: 1000 })).events || []).map((e) => ({ at: e.written_at, worker_id: e.worker_id, task_id: e.task_id, detail: e.message })); } catch { /* the receipt still stands without it */ }
  // What the run cost (run-cost.cjs). Under a recorded console close the reads are skipped (the close has 3.5 s), an interactive read is cut if the console closes during it.
  const orchUsed = partial && partial.orchestrator ? partial.orchestrator : null;
  const cost = ce && ce.hupSeen() ? { skipped: 'the console was closing' }
    : await RI.within(ce, require('./run-cost.cjs').costBlock({
      core, runId: parsed.runId, usage: orchUsed ? orchUsed.usage : null,
      estimator: ce ? require('./run-orch-cost.cjs').createEstimator({ core, runId: parsed.runId, orchestratorDir }) : null,
      cutShort: !!(stopReceipt || !orchUsed || orchUsed.killed_after_close || orchUsed.kill || orchUsed.exit_code !== 0),
      earlier: gotRun ? require('../core/run-lives.cjs').earlierFrom(gotRun.epochs) : null, reattached: !!(attachRow && attachRow.reattached), // a run that was carried on: what its earlier orchestrators cost
    }), 'the cost read', { skipped: 'the console closed first' }, () => {}).catch(() => ({ skipped: 'the read failed' }));
  const RA = require('./run-attention.cjs'); // what needs a look: the wakes' escalations and exceptions, the workers whose last turn failed, a red head at the end (not read once the console is closing)
  const attention = await RA.attentionFor({ core, runId: parsed.runId, wakes, ce, within: RI.within, landedOn: parsed.landedOn, failedTurn: partial ? partial.failed_turn : null, endedEarly: partial ? partial.ended_early : null, expired: ((endedRow && endedRow.merges_expired) || []).length });
  const goOn = attachRow && (attention.left || (partial && partial.ended_early)) ? require('./run-continue.cjs').blockOf({ runId: parsed.runId, argv: cont.rest, positional: fl.rest[0], specPath, dataDir: givenDir, left: attention.left, attention }) : null; // it left work or a merge the user had not approved, or its orchestrator failed it: how to carry it on
  const receiptPath = `${orchestratorDir}/run.json`;
  const receipt = {
    cost, attention,
    run_id: parsed.runId, mode, data_dir: dataDir, spec_path: specPath, orchestrator_dir: orchestratorDir,
    orchestrator: { ...orchestratorBlock, ...(await RID.orchestratorFacts()) }, store: storeBlock, orch_effort_requested: eff.effort, agent_settings: parsed.agentSettings, // ADR 0028 (SF3); ADR 0039 pid_created
    ended_by: endedBy, holds, polls, wakes, wakes_suppressed: wakesSuppressed, wakes_expired: wakesExpired,
    wakes_held: wakesHeld, pauses, ...(partial && partial.failed_turn ? { failed_turn: partial.failed_turn } : {}), ...(partial && partial.ended_early ? { ended_early: partial.ended_early } : {}), ...(goOn ? { continue: goOn } : {}), ...(partial && partial.stall ? { stall: partial.stall } : {}), ...(partial && partial.silence ? { orchestrator_silence: partial.silence } : {}), ...(leftovers && (leftovers.found.length || leftovers.not_taken) ? { orchestrator_leftovers: leftovers } : {}),
    stop: stopReceipt, ms: Date.now() - t0, receipt_path: null,
    ...require('./run-routing.cjs').receiptBlock(routingPin, gotRun), // the pin as the row holds it at the end, so a fallback in force is in the receipt; under --json the start-up progress lines are here
    levers: parsed.levers, ...(apiKey.on || apiKey.ignored ? { api_key_billing: apiKey } : {}), prompt_warnings: parsed.promptWarnings, on_embedder_failure_final: guard.mode(), memory_off: guard.memoryOff(), embedder: warm, dead_trees_at_start: deadTrees, ...(endedAtStart ? { ended_at_start: endedAtStart } : {}), ...(oldScratch ? { review_scratch_at_start: oldScratch } : {}), embedder_failures: guard.events(), ...(guard.reloads().length ? { embedder_reloads: guard.reloads() } : {}), ...(embedBounds && embedBounds.length ? { embedder_bounds: embedBounds } : {}),
    review_rounds: reviewRounds.value, review_rounds_reason: reviewRounds.reason,
    workers_closed: closed ? workersClosedBlock(closed, endedRow ? (endedRow.workers_marked_dead || []) : null) : null,
    ...(closeStages ? { close_stages: closeStages } : {}), ...DT.receiptBlock(driveTmpStart, DT.snapshot(DT.folder())), ...(await require('./run-prepared.cjs').left(core, parsed.runId)), // close_stages only with notes on; prepared_left: merges kept for the user
    ...(memoryEnd ? { memory_run_end: memoryEnd } : {}), ...(treesClosed ? { worktrees_closed: treesClosed } : {}), ...(workerTemp ? { worker_temp: workerTemp } : {}), ...(taskChecks || {}), ...(await require('../run/run-digest.cjs').receiptField(core, dataDir, parsed.runId)), ...require('../run/review-scratch.cjs').closeRun(dataDir, parsed.runId, parsed.levers, { waitMs: fastClose.requested() ? 0 : 3000 }), // the run-end memory jobs; the reviewers' scratch removed (ADR 0054 amendment 1)
  };
  try {
    fs.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, receipt_path: receiptPath }, null, 2)}\n`);
    receipt.receipt_path = receiptPath; require('./run-early-receipt.cjs').remove(orchestratorDir);
  } catch { /* the orchestrator dir may be gone in some edge case; the receipt still returns */ }
  (ce || intr).dispose(); // after run.json (L8): a SIGHUP while it is written is still recorded, not fatal

  return { code, text: renderText(receipt), json: receipt };
}

module.exports = { run, emptyOrchestratorBlock, renderText };
