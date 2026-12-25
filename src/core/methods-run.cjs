'use strict';
// methods-run.cjs — run and worker rows (api.md §3). Both tables are append-only: a "change" is a new
// row that supersedes its predecessor, and the current row of an id is its highest seq.
//
// A field absent from a worker.write is inherited from the worker's current row; an explicit null
// clears it. That keeps a caller from having to restate eighteen columns to move a state forward, and
// still leaves every historical row intact.

const path = require('node:path');
const fs = require('node:fs');
const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const LA = require('./live-as.cjs'); // a pid with the creation time the row records (ADR 0039)
const { WORKER_STATES, SUBSTRATES } = require('./schema.cjs');
const { parseRunRow } = require('./pause-parks.cjs');

const { setPaused, setEmbedderMode, setModelFallback, end } = require('./methods-run-life.cjs'); // split out; re-exported below
const { appendDead } = require('./lease-holder-dead.cjs'); // ADR 0026 amendment 1 (proposed)

const { EFFORT_LEVELS } = require('./effort-levels.cjs');
const { isPathId, pathIdMessage } = require('./path-id.cjs');
const MN = require('./memory-notice.cjs'); // pure too
const { parseMemoryBlock } = require('./memory-levers.cjs'); // pure: no requires, so the read path stays light

const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const fwd = (p) => String(p).replace(/\\/g, '/');

// The states that claim a live worker, and so must be re-checked against a pid when a new epoch attaches.
// build step 6e-4, ADR 0023 amendment 2 decision 5: 'paused' is no longer live — a parked worker's row
// carries no pid claim to re-check.
// ADR 0029 decision 2: 'stopping' joins them (a shutdown cut off after its stopping write leaves it), and
// run.end applies the same set to its own epoch (decision 1), so one constant serves both.
const LIFE_CLAIMING_STATES = new Set(['starting', 'running', 'idle', 'stopping']);
const ATTACH_SUSPECT = LIFE_CLAIMING_STATES;

// Fix round for 6f (diff-scope): `rows.cjs` (unowned) lacks paused_at/paused_by in COLUMNS.run, so
// rows.append would drop both. This local insert (its own shape, via exported bind/parseRow) adds them.
function appendRun(E, values, writtenBy, at = Date.now()) {
  const cols = [...rows.COLUMNS.run, 'paused_at', 'paused_by', 'pause_parks', 'memory_levers', 'project', 'project_dir', 'embedder_mode', 'revived_epoch', 'memory_notice', 'merge_into', 'run_mode', 'cross_run_merge', 'budget', 'retrieval_routing', 'harness', 'merge_checks', 'api_billing', 'background_hold']; // item 1: 6th local column; ADR 0041 decision 1: the memory levers and the project
  const all = [...cols, 'written_at', 'written_by'];
  const sql = `INSERT INTO run(${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`;
  const params = cols.map(c => rows.bind(values[c]));
  params.push(at, String(writtenBy));
  const info = E.store.p(sql).run(...params);
  const seq = Number(info.lastInsertRowid);
  return parseRunRow(rows.parseRow('run', E.store.p('SELECT * FROM run WHERE seq = ?').get(seq)));
}

async function attach(E, caller, args) {
  const adapterPid = Number(args.adapter_pid);
  if (!Number.isFinite(adapterPid) || adapterPid <= 0) throw err('E_ARGS', 'run.attach needs the adapter_pid of the process making the call');
  // ADR 0028 decision 5 (S6b fix round, SF1): the launching attach states the level or null; the core is
  // the boundary, so anything else is refused before a row is written.
  const effortGiven = args.orch_effort_requested !== undefined;
  if (effortGiven && args.orch_effort_requested !== null && !EFFORT_LEVELS.includes(args.orch_effort_requested)) {
    throw err('E_ARGS', `run.attach orch_effort_requested must be null or one of ${EFFORT_LEVELS.join(', ')}`, { orch_effort_requested: args.orch_effort_requested });
  }
  const fixCapGiven = args.max_fix_rounds !== undefined;
  if (fixCapGiven && args.max_fix_rounds !== null && !(Number.isSafeInteger(args.max_fix_rounds) && args.max_fix_rounds >= 0)) {
    throw err('E_ARGS', 'run.attach max_fix_rounds must be null or a non-negative integer', { max_fix_rounds: args.max_fix_rounds });
  }
  const followGiven = args.max_follow_ups !== undefined;
  if (followGiven && args.max_follow_ups !== null && !(Number.isSafeInteger(args.max_follow_ups) && args.max_follow_ups >= 0)) {
    throw err('E_ARGS', 'run.attach max_follow_ups must be null or a non-negative integer', { max_follow_ups: args.max_follow_ups });
  }
  const conflictGiven = args.max_conflict_rounds !== undefined;
  if (conflictGiven && args.max_conflict_rounds !== null && !(Number.isSafeInteger(args.max_conflict_rounds) && args.max_conflict_rounds >= 0)) {
    throw err('E_ARGS', 'run.attach max_conflict_rounds must be null or a non-negative integer', { max_conflict_rounds: args.max_conflict_rounds });
  }
  const hardCapGiven = args.fix_hard_cap !== undefined;
  if (hardCapGiven && args.fix_hard_cap !== null && !(Number.isSafeInteger(args.fix_hard_cap) && args.fix_hard_cap >= 0)) {
    throw err('E_ARGS', 'run.attach fix_hard_cap must be null or a non-negative integer', { fix_hard_cap: args.fix_hard_cap });
  }
  const hardSrcGiven = args.fix_hard_cap_source !== undefined;
  if (hardSrcGiven && args.fix_hard_cap_source !== null && (typeof args.fix_hard_cap_source !== 'string' || args.fix_hard_cap_source.length > 80)) {
    throw err('E_ARGS', 'run.attach fix_hard_cap_source must be null or a short string', { fix_hard_cap_source: args.fix_hard_cap_source });
  }
  if (hardCapGiven !== hardSrcGiven) { // one fact: a cap without its source, or a source without its cap, is refused whole (nothing guessed, nothing written)
    throw err('E_ARGS', `run.attach takes fix_hard_cap and fix_hard_cap_source together (a pair, both or neither); got only ${hardCapGiven ? 'fix_hard_cap' : 'fix_hard_cap_source'}, so nothing was changed`, { fix_hard_cap: args.fix_hard_cap, fix_hard_cap_source: args.fix_hard_cap_source });
  }
  const buildsGiven = args.max_parallel_builds !== undefined;
  if (buildsGiven && args.max_parallel_builds !== null && !(Number.isSafeInteger(args.max_parallel_builds) && args.max_parallel_builds > 0)) {
    throw err('E_ARGS', 'run.attach max_parallel_builds must be null or a positive integer', { max_parallel_builds: args.max_parallel_builds });
  }
  const silentGiven = args.silent_after_ms !== undefined;
  if (silentGiven && args.silent_after_ms !== null && !(Number.isSafeInteger(args.silent_after_ms) && args.silent_after_ms > 0)) {
    throw err('E_ARGS', 'run.attach silent_after_ms must be null or a positive integer', { silent_after_ms: args.silent_after_ms });
  }
  const attribGiven = args.allow_commit_attribution !== undefined;
  if (attribGiven && args.allow_commit_attribution !== null && typeof args.allow_commit_attribution !== 'boolean') throw err('E_ARGS', 'run.attach allow_commit_attribution must be null or a boolean', { allow_commit_attribution: args.allow_commit_attribution });
  const parallelGiven = args.max_parallel_evaluations !== undefined;
  if (parallelGiven && args.max_parallel_evaluations !== null && !(Number.isSafeInteger(args.max_parallel_evaluations) && args.max_parallel_evaluations > 0)) {
    throw err('E_ARGS', 'run.attach max_parallel_evaluations must be null or a positive integer', { max_parallel_evaluations: args.max_parallel_evaluations });
  }
  // ADR 0041 decision 1: the memory levers (the parsed block as JSON text) and the project name, written once by
  // the launching attach and carried forward like max_fix_rounds. The core is the boundary: bad values are refused.
  const leversGiven = args.memory_levers !== undefined;
  let resolvedLevers = null; // the block as parseMemoryBlock resolves it, stored in place of the raw one
  if (leversGiven && args.memory_levers !== null) {
    let parsed = null;
    try { parsed = typeof args.memory_levers === 'string' ? JSON.parse(args.memory_levers) : null; } catch { /* refused below */ }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw err('E_ARGS', 'run.attach memory_levers must be null or the JSON text of an object', { memory_levers: args.memory_levers });
    }
    const checked = parseMemoryBlock(parsed);
    if (checked.error) throw err('E_ARGS', `run.attach memory_levers is not a valid memory block: ${checked.error}`, { memory_levers: args.memory_levers });
    resolvedLevers = JSON.stringify(checked.value); // resolve once: the core readers and the run manager then read the same levers
  }
  const noticeGiven = args.memory_notice !== undefined;
  if (noticeGiven && args.memory_notice !== null && !MN.CODES.includes(args.memory_notice)) {
    throw err('E_ARGS', `run.attach memory_notice must be null or one of ${MN.CODES.join(', ')}`, { memory_notice: args.memory_notice });
  }
  if (args.budget_usd != null) require('./run-budget.cjs').checkLimit(args.budget_usd, 'budget_usd');
  const modeGiven = args.embedder_mode !== undefined;
  if (modeGiven && args.embedder_mode !== null && !require('./embedder-mode.cjs').normalize(args.embedder_mode)) throw err('E_ARGS', 'run.attach embedder_mode must be null, required, keyword or off', { embedder_mode: args.embedder_mode });
  // A merge into a user's branch: the setting and the run's mode are the launching process's (operator role) to state, never the orchestrator's.
  const mergeGiven = args.merge_into !== undefined, modeSet = args.run_mode !== undefined;
  // ADR 0071 decision 3: the user's default plan is stated by the launching process, never by the orchestrator whose tasks it fills.
  const policyGiven = args.policy_default !== undefined;
  if (policyGiven && caller.role !== 'operator') throw err('E_ROLE', 'run.attach policy_default is stated by the process that launched the run, never by the orchestrator', { role: caller.role });
  const policyDefault = policyGiven && args.policy_default !== null ? JSON.stringify(require('./policy-plan.cjs').check(args.policy_default, 'run.attach policy_default')) : null;
  if ((mergeGiven || modeSet) && caller.role !== 'operator') throw err('E_ROLE', 'run.attach merge_into and run_mode are stated by the process that launched the run, never by the orchestrator', { role: caller.role });
  const checksGiven = args.merge_checks !== undefined; // the run's merge checks: the launching process's to state (run-merge-checks.cjs)
  if (checksGiven && caller.role !== 'operator') throw err('E_ROLE', 'run.attach merge_checks is stated by the process that launched the run, never by the orchestrator', { role: caller.role });
  const mergeChecks = checksGiven ? require('./run-merge-checks.cjs').forAttach(args.merge_checks) : null;
  if (args.merge_checks_locked !== undefined && (typeof args.merge_checks_locked !== 'boolean' || !checksGiven)) throw err('E_ARGS', 'run.attach merge_checks_locked must be a boolean and goes with merge_checks (state the list to lock, [] to lock none)', { field: 'merge_checks_locked' });
  const crossGiven = args.cross_run_merge !== undefined;
  if (crossGiven && caller.role !== 'operator') throw err('E_ROLE', 'run.attach cross_run_merge is stated by the process that launched the run, never by the orchestrator', { role: caller.role });
  if (crossGiven && args.cross_run_merge !== null && typeof args.cross_run_merge !== 'boolean') throw err('E_ARGS', 'run.attach cross_run_merge must be null or a boolean', { cross_run_merge: args.cross_run_merge });
  if (mergeGiven && args.merge_into !== null && !['ask', 'allowed'].includes(args.merge_into)) throw err('E_ARGS', 'run.attach merge_into must be null, ask or allowed', { merge_into: args.merge_into });
  if (modeSet && args.run_mode !== null && !['headless', 'interactive'].includes(args.run_mode)) throw err('E_ARGS', 'run.attach run_mode must be null, headless or interactive', { run_mode: args.run_mode });
  const harnessGiven = args.harness !== undefined && args.harness !== null;
  if (harnessGiven) require('./run-harness.cjs').check(args.harness, caller);
  const dirGiven = args.project_dir !== undefined;
  if (dirGiven && args.project_dir !== null && !(typeof args.project_dir === 'string' && args.project_dir.length > 0 && args.project_dir.length <= 1024)) {
    throw err('E_ARGS', 'run.attach project_dir must be null or a directory path', { project_dir: args.project_dir });
  }
  const projectGiven = args.project !== undefined;
  if (projectGiven && args.project !== null && !(typeof args.project === 'string' && PROJECT_RE.test(args.project))) {
    throw err('E_ARGS', 'run.attach project must be null or match ^[a-z0-9][a-z0-9._-]{0,63}$', { project: args.project });
  }
  const runId = caller.run_id;
  // A pid that is alive but whose creation time differs from the row's is another process (ADR 0039): one snapshot, taken only when
  // a suspect row has a live pid and a recorded time, answers for all of them. It is awaited before the run row is read, so the
  // await adds nothing between that read and the write.
  const identity = await LA.prepare(rows.currentAll(E.store, 'worker').filter((w) => w.run_id === runId && ATTACH_SUSPECT.has(w.state)).map((w) => ({ pid: w.pid, created: w.pid_created })));
  const t = Date.now();
  let prev = rows.current(E.store, 'run', runId);
  // ADR 0041: the project is named by the spec, or derived by `belay run` before the call (ADR 0041 amendment), and it is named once. The run row's project column (what a caller's reach and the
  // `project` alias resolve through) and the resolved levers' project must be the same name, else the orchestrator would write to one project while its
  // levers describe another. Refused here, with nothing written.
  if (resolvedLevers !== null) {
    const effective = projectGiven ? args.project : (prev ? prev.project : null);
    const leverProject = JSON.parse(resolvedLevers).project;
    if (effective && effective !== leverProject) { // a project column that is unset stays unset: nothing can then resolve to a project
      throw err('E_ARGS', `run.attach: the run's project is ${effective === null || effective === undefined ? 'not set' : JSON.stringify(effective)} and its memory levers name ${leverProject === null || leverProject === undefined ? 'no project' : JSON.stringify(leverProject)}; the spec names the project once (memory.project) and both must agree`, { project: effective || null, memory_project: leverProject || null });
    }
  }
  // ADR 0029 amendment 4 (proposed): an ended run stays ended. Only the run process (role operator, the launching attach of
  // a re-run) opens a new epoch over an ended one; the orchestrator's adapter, whose first core call can land after the
  // run closed, is refused. A refusal writes nothing, so the late caller reopens nothing and the run reads as ended.
  if (prev && prev.ended_at != null && caller.role === 'orchestrator') {
    throw err('E_ARGS', `run ${runId} has already ended; an orchestrator adapter cannot reopen it`, { run_id: runId, ended_at: prev.ended_at, epoch: prev.epoch });
  }
  // An operator attach (the run process) over an unended run whose recorded adapter is VERIFIED to be still that process (the pid answers and
  // the recorded creation time matches) is refused with nothing written. Anything less (no creation time, an unreadable snapshot) lets the attach
  // through with a warning, as before: a refusal that is wrong is worse than the takeover it guards against. The run's own orchestrator, whose MCP
  // adapter may have attached first, is never the other life (same orchestrator_pid).
  const warnings = [];
  if (prev && prev.ended_at == null && caller.role === 'operator' && Number(prev.adapter_pid) !== adapterPid
    && !(args.orchestrator_pid != null && Number(prev.orchestrator_pid) === Number(args.orchestrator_pid))) {
    const RL = require('./run-live.cjs');
    const a = await RL.adapterState(prev);
    if (a.state === 'live') throw err('E_RUN_LIVE', RL.liveMessage(runId, prev), { run_id: runId, adapter_pid: prev.adapter_pid, epoch: prev.epoch, adapter_state: a.state, detail: a.detail });
    if (a.state === 'unverifiable') warnings.push(RL.unverifiedWarning(runId, prev, a));
    // The snapshot awaited above can take about a second; another writer of this row (a pause, a budget raise, the old life's
    // run.end) may have committed meanwhile. Read the row again so the next epoch is built from it, with nothing awaited after.
    const checked = prev;
    prev = rows.current(E.store, 'run', runId);
    // The gates above decided on the row as first read. If another attach committed meanwhile, the re-read row names an adapter
    // that was never checked: write nothing and let the caller retry against it.
    if (prev && checked && (Number(prev.epoch) !== Number(checked.epoch) || Number(prev.adapter_pid) !== Number(checked.adapter_pid))) {
      throw err('E_BUSY', `another attach committed meanwhile for run ${runId} (epoch ${checked.epoch} to ${prev.epoch}); nothing was written; retry`, { op: 'attach', run_id: runId, epoch: prev.epoch, adapter_pid: prev.adapter_pid });
    }
  }
  const epoch = prev ? Number(prev.epoch || 0) + 1 : 1;
  const by = E.writtenBy(caller);

  // A reattach means the previous adapter is gone. Any worker the old epoch left claiming a life, whose
  // pid is no longer alive, is dead — and saying so is derived from a pid check, never self-reported.
  //
  // `idle` claims a life too. It is Codex between turns, whose process exits by design while the thread
  // lives (api.md §2), so its pid is legitimately gone and it was skipped here. Across a session end
  // that made it the one state a worker could survive in for ever: a stale pid, no adapter, and never
  // named in workers_marked_dead. The thread may still be resumable, but the worker is not running, and
  // the next epoch has no process to attach to.
  const marked = [];
  if (prev) {
    for (const w of rows.currentAll(E.store, 'worker')) {
      if (w.run_id !== runId) continue;
      if (!ATTACH_SUSPECT.has(w.state)) continue;
      if (identity.runsAs(w.pid, w.pid_created)) continue;
      // 6e-2, should-fix methods-run.cjs:45: a row the core itself appends over a paused row must not
      // inherit its paused_at/paused_by — this row is not itself paused, and api.md §2 promises both
      // null on every row that is not (writeWorker's own rule, unreachable here since this bypasses it).
      // ADR 0068 (proposed): the adapter that crashed wrote no end for this life, so its unreported turns are estimated here as run.end does.
      appendDead(E, require('./cost-estimate.cjs').apply(E.dataDir, { ...w, state: 'dead', exited_at: w.exited_at == null ? t : w.exited_at, paused_at: null, paused_by: null }), by, t);
      marked.push(w.id);
    }
  }

  // 6f-2 design item 4 (should-fix, methods-run.cjs:77, first review 1b): forward a pause only from a
  // previous epoch that has not itself ended — an ended epoch's own `paused_at`/`paused_by` are always
  // null already (run.end below), but a belated write reaching this rule any other way must not resurrect
  // a pause nothing holds on a new epoch of the same run id (probe `stale`).
  const carryPause = prev && prev.ended_at == null;
  // ADR 0046 decision 1 (audit D36): an attach over an unended row whose adapter no longer answers revives a run that lapsed without a
  // run.end, as a re-run over an ended row does, so its tasks queue behind a run that took its paths meanwhile. An attach while the previous
  // adapter still answers (the orchestrator's adapter after the run process) is the same life and moves nothing.
  // A reused pid reads as live, which fails towards keeping the old order, never towards a second owner.
  const lapsed = !!(carryPause && !pidAlive(prev.adapter_pid));
  const revivedEpoch = lapsed ? epoch : null; // an attach of a life that never lapsed writes null, which never moves a run's priority
  const run = E.store.tx(() => { const written = appendRun(E, {
    id: runId,
    epoch,
    orchestrator_pid: args.orchestrator_pid == null ? (prev ? prev.orchestrator_pid : null) : args.orchestrator_pid,
    adapter_pid: adapterPid,
    // ADR 0039 decision 1: creation times from a spawn-time snapshot; null when not given or the read failed.
    adapter_pid_created: args.adapter_pid_created == null ? null : args.adapter_pid_created,
    started_at: prev ? prev.started_at : t,
    ended_at: null,
    exit_reason: null,
    // build step 6f, ADR 0023 amendment 3 decision 4.1: a pause recorded on the run row survives a
    // reattach (the run process itself never reattaches mid-life, but nothing else guarantees that).
    paused_at: carryPause ? prev.paused_at : null,
    paused_by: carryPause ? prev.paused_by : null,
    pause_parks: carryPause ? prev.pause_parks : null, // item 1 (amendment 4 decision 1): carried the same rule
    // ADR 0028 decision 5: what `belay run --effort` asked for. A key present is written as given, null
    // included (MF1); an absent key (the orchestrator's own adapter) inherits, but only from an unended
    // epoch, the carryPause rule: an ended epoch's level is never this epoch's.
    orch_effort_requested: effortGiven ? args.orch_effort_requested : (carryPause ? prev.orch_effort_requested : null),
    // ADR 0031 decision 6: the fix-round cap `belay run` launched with, same carry rule as the effort.
    max_fix_rounds: fixCapGiven ? args.max_fix_rounds : (carryPause ? prev.max_fix_rounds : null),
    max_follow_ups: followGiven ? args.max_follow_ups : (carryPause ? prev.max_follow_ups : null), // same carry rule
    max_conflict_rounds: conflictGiven ? args.max_conflict_rounds : (carryPause ? prev.max_conflict_rounds : null), // same carry rule
    // The cap and its source are one fact: both named (checked above) or neither, which carries both.
    fix_hard_cap_source: hardSrcGiven ? args.fix_hard_cap_source : (carryPause ? prev.fix_hard_cap_source : null),
    fix_hard_cap: hardCapGiven ? args.fix_hard_cap : (carryPause ? prev.fix_hard_cap : null),
    max_parallel_evaluations: parallelGiven ? args.max_parallel_evaluations : (carryPause ? prev.max_parallel_evaluations : null), // same carry rule
    silent_after_ms: silentGiven ? args.silent_after_ms : (carryPause ? prev.silent_after_ms : null), // same carry rule
    allow_commit_attribution: attribGiven ? (args.allow_commit_attribution === true ? 1 : null) : (carryPause ? prev.allow_commit_attribution : null), // same carry rule
    max_parallel_builds: buildsGiven ? args.max_parallel_builds : (carryPause ? prev.max_parallel_builds : null), // same carry rule
    memory_levers: leversGiven ? (args.memory_levers === null ? null : resolvedLevers) : (carryPause ? prev.memory_levers : null), // same carry rule
    project: projectGiven ? args.project : (carryPause ? prev.project : null),
    memory_notice: noticeGiven ? args.memory_notice : (carryPause ? prev.memory_notice : null), // same carry rule
    project_dir: dirGiven ? args.project_dir : (carryPause ? prev.project_dir : null),
    revived_epoch: revivedEpoch,
    merge_into: mergeGiven ? args.merge_into : (carryPause ? prev.merge_into : null), run_mode: modeSet ? args.run_mode : (carryPause ? prev.run_mode : null), // same carry rule
    cross_run_merge: crossGiven ? (args.cross_run_merge === null ? null : Number(args.cross_run_merge)) : (carryPause ? prev.cross_run_merge : null), // same carry rule
    merge_checks: checksGiven ? mergeChecks : (carryPause ? prev.merge_checks : null), // same carry rule
    budget_usd: require('./run-budget.cjs').attachLimit(args, prev, carryPause), // dollar limit; a raised limit goes on with the run
    budget: require('./run-budget.cjs').attachRecord(args, prev), // over an ended row too: what was spent, raised and overridden is the run's, not one life's
    orch_model_fallback: carryPause && !lapsed ? prev.orch_model_fallback : null, orch_model: carryPause && !lapsed && prev.orch_model_fallback ? prev.orch_model : null, // a live switch survives a re-attach of the same life, never a revived run's fresh session
    policy_default: policyGiven ? policyDefault : (carryPause ? prev.policy_default : null), // same carry rule
    harness: require('./run-harness.cjs').record(harnessGiven ? args.harness : null, carryPause ? prev.harness : null), // ADR 0082: the build that wrote this epoch's row, never a caller's word
    api_billing: carryPause ? prev.api_billing : null, // same carry rule: a revived run's opt-in is stated again at its own start (run.setBilling)
    background_hold: carryPause && !lapsed ? prev.background_hold : null, // the run process's own, so only for the same life (run-background-hold.cjs)
    retrieval_routing: null, // the search setup 0.7.0 and older pinned; never carried, so a run they left goes on with the one search there is
    embedder_mode: modeGiven ? (args.embedder_mode === null ? null : require('./embedder-mode.cjs').normalize(args.embedder_mode)) : (carryPause ? prev.embedder_mode : null),
  }, by, t);
  if (checksGiven) require('./run-merge-checks.cjs').recordAttach(E, caller, carryPause ? prev : null, mergeChecks, args.merge_checks_locked === true); // the starting list, or the operator's later change of it, as a receipt, in the row's own transaction
  return written; });
  E.noteWrite();
  // ADR 0046 decision 1: a re-attached run's unfinished tasks hold their files again; name any that now clash with another live run's.
  const overlaps = prev ? require('./task-holds.cjs').resumeOverlaps(E.store, runId) : [];
  return { run, epoch, reattached: !!prev, previous: parseRunRow(prev), workers_marked_dead: marked, overlaps, ...(warnings.length ? { warnings } : {}) }; // item c
}


async function getRun(E, caller) {
  const run = parseRunRow(rows.current(E.store, 'run', caller.run_id)), epochs = rows.history(E.store, 'run', caller.run_id);
  const lives = require('./run-lives.cjs').livesOf(epochs); // `orch_since` as run.list gives it: when the present life of a run that was carried on began
  return { run: run && lives.length > 1 ? { ...run, orch_since: Number(lives[lives.length - 1][0].written_at) } : run, epochs };
}

// build step 4a: a read with no counterpart before it — there was no way for a caller with no run id
// argument to find the current run, because status.get and run.get both read the run named by
// caller.run_id, fixed at openCore. `alive` is derived the same way status.get's run-alive rung
// derives it: the row has not ended and its adapter_pid answers a pid check right now.
//
// `life_pids` is every distinct { pid, created } adapter pid the run's PRESENT life has recorded: the rows after the last ended row that a live
// row follows, the current row included. A run id is reused (a re-run over an ended row, a spec that names its run id) and
// an orchestrator's attach overwrites `adapter_pid` with an adapter that exits before the close, so neither the current row nor the
// run id's first row ever names the process that still owns the store through the close; some row of the present life does (audit D35).
// A reader matches the owner lock's pid (and creation time) against this list.
function lifePids(hist) {
  let start = 0;
  // A life ends where an ended row is followed by a row that is not: the run process's own run.end appends a second ended row after
  // the orchestrator's, and that pair is one close, not two lives.
  for (let i = 0; i + 1 < hist.length; i++) if (hist[i].ended_at != null && hist[i + 1].ended_at == null) start = i + 1;
  const seen = new Set(), out = [];
  for (const r of hist.slice(start)) {
    if (r.adapter_pid == null) continue;
    const k = r.adapter_pid + ':' + r.adapter_pid_created;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ pid: r.adapter_pid, created: r.adapter_pid_created == null ? null : r.adapter_pid_created });
  }
  return out;
}
async function listRuns(E) {
  const hist = new Map();
  for (const r of E.store.p('SELECT id, seq, ended_at, written_at, adapter_pid, adapter_pid_created, revived_epoch, epoch, written_by, orchestrator_pid FROM run ORDER BY seq').all()) {
    if (!hist.has(r.id)) hist.set(r.id, []);
    hist.get(r.id).push(r);
  }
  // A run that was carried on: what its earlier orchestrators cost, and when the present life began (run-lives.cjs). One row is read for each earlier life.
  const RL = require('./run-lives.cjs');
  const carried = ({ id, budget }) => {
    const lives = RL.livesOf(hist.get(id));
    return lives.length < 2 ? {} : { orch_earlier: RL.earlierOf(lives.slice(0, -1).map(l => E.store.p('SELECT * FROM run WHERE seq = ?').get(l[l.length - 1].seq)), { budget }), orch_since: Number(lives[lives.length - 1][0].written_at) };
  };
  const runs = rows.currentAll(E.store, 'run')
    .map(r => parseRunRow({ ...r, ...carried(r), alive: !!(r.ended_at == null && pidAlive(r.adapter_pid)), life_pids: lifePids(hist.get(r.id) || []), life_started_at: require('./merge-checks-log.cjs').lifeStartOf(hist.get(r.id) || []) }))
    .sort((a, b) => b.seq - a.seq);
  return { runs };
}

// build step 6b: only worker.forget writes 'forgotten' — a caller that names it here is refused before
// the merge ever sees it, so worker.write cannot be used to fake the one fact worker.forget derives.
function refuseForgottenArg(id) {
  throw err('E_ARGS', "worker.write refuses state: 'forgotten'; only worker.forget writes it", { worker_id: id });
}

async function writeWorker(E, caller, args) {
  if (!args.id || typeof args.id !== 'string') throw err('E_ARGS', 'worker.write needs the worker id as a string');
  if (args.state === 'forgotten') refuseForgottenArg(args.id);
  // Only the call's own started_at is checked, never an inherited one, so a row already bad can still be written.
  if (args.started_at != null && !Number.isSafeInteger(args.started_at)) {
    throw err('E_ARGS', `worker.write needs started_at for worker ${args.id} as a safe integer of epoch milliseconds, and this write carried ${typeof args.started_at === 'object' ? 'an object' : String(args.started_at).slice(0, 80)}`, { worker_id: args.id });
  }
  // `running` is refused unless its pid runs as the process the row records (ADR 0039), so a pid another process now holds is
  // not alive for it. The snapshot is taken here, before the read-then-append below, which has no await. It costs about a second,
  // so the adapter that holds the child (the caller is the run's bound adapter) and restates a row whose pid is unchanged
  // takes none: spawn already proved the identity, and its own turn writes would pay it every turn.
  const createdOfPid = (row, pid) => (args.pid_created !== undefined ? args.pid_created : (row && row.pid === pid ? row.pid_created : null));
  const peek = rows.current(E.store, 'worker', args.id);
  const peekPid = args.pid !== undefined ? args.pid : (peek ? peek.pid : null);
  const peekRun = caller.role === 'orchestrator' ? rows.current(E.store, 'run', caller.run_id) : null;
  const holdsChild = !!(peek && peekRun && caller.pid != null && Number(peekRun.adapter_pid) === Number(caller.pid) && peek.pid === peekPid);
  const identity = await LA.prepare(!holdsChild && (args.state === undefined || args.state === 'running') ? [{ pid: peekPid, created: createdOfPid(peek, peekPid) }] : []);
  const prev = rows.current(E.store, 'worker', args.id);
  // ADR 0029 amendment 4 (proposed): an ended run takes no worker write from its orchestrator adapter. Whatever the adapter was
  // doing when the run closed (a worker_spawn in flight) writes nothing into it; run.end and the operator are not affected.
  // Checked after the snapshot await above, so the check and the append are one step.
  if (caller.role === 'orchestrator') {
    const run = rows.current(E.store, 'run', caller.run_id);
    if (run && run.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended; worker ${args.id} was not written`, { run_id: caller.run_id, ended_at: run.ended_at, worker_id: args.id });
  }
  // The id is a directory under the data dir. A row that already exists is restated whatever its id (a store may hold an older one); a new row needs a valid id.
  if (!prev && !isPathId(args.id)) throw err('E_ARGS', `worker.write: ${pathIdMessage('worker id', args.id)}`, { worker_id: String(args.id).slice(0, 80), field: 'worker_id' });
  // W2-3 amendment 2 (B2): a restating write names the row it restates. This method has no await between this read
  // and the append below, so the check and the append are one step; a mismatch appends nothing and is not an error.
  if (args.expect_seq != null && (!prev || prev.seq !== args.expect_seq)) {
    return { skipped: true, reason: 'superseded', current_seq: prev ? prev.seq : null };
  }
  if (caller.role === 'orchestrator') require('./worker-run-guard.cjs').refuseOtherRun(E, caller, args, prev); // its own run's rows only (audit 0.3.1 P6)
  const merged = { ...(prev || {}), ...args };
  merged.run_id = merged.run_id || caller.run_id;
  if (!merged.state || !WORKER_STATES.includes(merged.state)) {
    throw err('E_ARGS', `worker.state must be one of ${WORKER_STATES.join(', ')}, and this write carried ${JSON.stringify(merged.state)}`, { worker_id: args.id });
  }
  if (merged.substrate && !SUBSTRATES.includes(merged.substrate)) {
    throw err('E_ARGS', `worker.substrate must be one of ${SUBSTRATES.join(', ')}, and this write carried ${JSON.stringify(merged.substrate)}`, { worker_id: args.id });
  }
  // A row cannot say both that it is alive and that it exited. The merge inherits every field the
  // caller left out, so without this a worker restarted into `running` still carries the previous
  // life's exited_at, exit_code and exit_signal: the self-contradiction the ladder exists to prevent.
  if (merged.state === 'starting' || merged.state === 'running') {
    merged.exited_at = null; merged.exit_code = null; merged.exit_signal = null;
  }
  // A row not itself paused must not inherit a stale pause from the row it merges over; a row written
  // paused needs both fields as real values (build step 6e; unchanged by 6e-4).
  if (merged.state !== 'paused') { merged.paused_at = null; merged.paused_by = null; }
  else if (typeof merged.paused_by !== 'string' || !merged.paused_by || !Number.isInteger(merged.paused_at)) {
    throw err('E_ARGS', `worker.write needs paused_by as a non-empty string and paused_at as an integer to write worker ${args.id} paused`, { worker_id: args.id });
  }
  // api.md §2: `running` is a claim about a process, refused unless the pid is alive right now. build
  // step 6e-4, ADR 0023 amendment 2 decision 5: `paused` is no longer such a claim — a park's own row is
  // written from the exit handler, after the pid has already gone.
  if (merged.state === 'running' && !identity.runsAs(merged.pid, createdOfPid(prev, merged.pid))) {
    throw err('E_WORKER_NOT_LIVE', `worker ${args.id} cannot be written as ${merged.state} because pid ${merged.pid} is not alive`, { worker_id: args.id, pid: merged.pid == null ? null : merged.pid });
  }
  require('./cost-estimate.cjs').apply(E.dataDir, merged); // a stopped or dead row's unreported last turn, from its stream
  const t = Date.now();
  // ADR 0026 amendment 1 (proposed): a first dead row releases the worker's leases unless a restart keeps them (keep_leases).
  const firstDead = merged.state === 'dead' && !(prev && prev.state === 'dead');
  merged.leases_released = firstDead || merged.state !== 'dead' ? null : prev.leases_released; // derived, never the caller's
  // release_leases (amendment 2): a relaunch that kept a death's leases and then failed restates that dead row to release them. A dead
  // worker that holds nothing has nothing to release: nothing is written, and the answer says so (invariant 5).
  if (args.release_leases === true && prev && prev.state === 'dead' && merged.state === 'dead' && !require('./lease-holder-dead.cjs').holdsAny(E.store, args.id)) {
    return { skipped: true, reason: 'nothing_to_release', current_seq: prev.seq };
  }
  const release = merged.state === 'dead' && (args.release_leases === true || (firstDead && args.keep_leases !== true));
  const row = release ? appendDead(E, merged, E.writtenBy(caller), t).row : rows.append(E.store, 'worker', merged, E.writtenBy(caller), t);
  E.noteWrite();
  return row;
}

function decorate(w) {
  const t = Date.now();
  return {
    ...w,
    pid_alive: pidAlive(w.pid),
    last_event_age_ms: w.last_event_at == null ? null : t - Number(w.last_event_at),
  };
}

// build step 4c: the stream file is a fact of the data dir layout (api.md §1), not of the store, and
// this is the one place that states it — src/run/launch.cjs's workerDir derives the same path for the
// orchestrator adapter's own writer, and the CLI (which must not import src/run) reads it from here.
function streamPathOf(dataDir, workerId) {
  return fwd(path.join(dataDir, 'workers', workerId, 'stream.jsonl'));
}

async function getWorker(E, caller, args) {
  if (!args.worker_id) throw err('E_ARGS', 'worker.get needs a worker_id');
  const w = rows.current(E.store, 'worker', args.worker_id);
  if (!w) throw err('E_NOT_FOUND', `no worker row exists for ${args.worker_id}`, { worker_id: args.worker_id });
  const streamPath = streamPathOf(E.dataDir, args.worker_id);
  let streamBytes = null;
  try { streamBytes = fs.statSync(streamPath).size; } catch { streamBytes = null; }
  const task = rows.workerTasks(E.store, w.id).get(w.id);
  return { ...decorate(w), ...(task ? { task_id: task } : {}), stream_path: streamPath, stream_bytes: streamBytes };
}

async function listWorkers(E, caller, args) {
  const states = Array.isArray(args.states) && args.states.length ? new Set(args.states) : null;
  // build step 6b: a forgotten row is hidden from the default listing (it superseded a worker the
  // operator asked to forget), and shown only when the caller names 'forgotten' explicitly.
  const all = rows.currentAll(E.store, 'worker').filter(w => (states ? states.has(w.state) : w.state !== 'forgotten'));
  const tasks = rows.workerTasks(E.store); // the worker row's task_id is spawn-only: the current task is derived from the leases
  return { workers: all.map(w => ({ ...decorate(w), ...(tasks.has(w.id) ? { task_id: tasks.get(w.id) } : {}) })) };
}

// build step 6b, design item 2: supersedes a dead worker's rows as 'forgotten', never a DELETE (api.md
// §1: rows supersede, never mutate). Operator only (engine.cjs). Inside one transaction: the read that
// authorises the write and the write itself, so a worker that goes live between the check and the
// append cannot be forgotten out from under it.
// build step 6e-4: 'paused' dropped — a parked worker is never live, so worker.forget accepts one outright.
const FORGET_LIVE_STATES = new Set(['starting', 'running', 'idle', 'stopping']);

async function forgetWorker(E, caller, args) {
  if (!args.worker_id) throw err('E_ARGS', 'worker.forget needs a worker_id');
  const { prev, alive, row, workerRows } = E.store.tx(() => {
    const p = rows.current(E.store, 'worker', args.worker_id);
    if (!p) throw err('E_NOT_FOUND', `no worker row exists for ${args.worker_id}`, { worker_id: args.worker_id });
    if (p.state === 'forgotten') {
      throw err('E_ARGS', `worker ${args.worker_id}'s current row (seq ${p.seq}) is already forgotten`, { worker_id: args.worker_id, seq: p.seq });
    }
    const isAlive = pidAlive(p.pid);
    if (FORGET_LIVE_STATES.has(p.state) && isAlive) {
      throw err('E_WORKER_LIVE', `worker ${args.worker_id} is ${p.state} with pid ${p.pid} alive; kill it before forgetting it`,
        { worker_id: args.worker_id, state: p.state, pid: p.pid, pid_alive: true });
    }
    const t = Date.now();
    const workerRowsBefore = rows.history(E.store, 'worker', args.worker_id).length;
    // 6e-2, should-fix methods-run.cjs:45 (the same rule as run.attach's dead row above): a forgotten
    // row is not itself paused, so it must not inherit a paused row's paused_at/paused_by.
    const r = rows.append(E.store, 'worker', { ...p, state: 'forgotten', paused_at: null, paused_by: null }, E.writtenBy(caller), t);
    return { prev: p, alive: isAlive, row: r, workerRows: workerRowsBefore };
  });
  E.noteWrite();
  // Descriptive facts, not part of what authorised the write: what this worker leaves behind.
  const leases = rows.currentAll(E.store, 'lease')
    .filter(l => l.holder === args.worker_id && l.released_at == null)
    .map(l => l.id);
  const checkpoints = E.store.p('SELECT COUNT(*) AS n FROM checkpoint WHERE worker_id = ?').get(args.worker_id).n;
  const memoryRows = E.store.p('SELECT COUNT(*) AS n FROM memory_entries WHERE worker_id = ?').get(args.worker_id).n;
  return {
    worker_id: args.worker_id, run_id: prev.run_id,
    row_before: { seq: prev.seq, state: prev.state, pid: prev.pid, pid_alive: alive },
    row_after: row,
    superseded: { worker_rows: workerRows },
    left: { leases_unreleased: leases, checkpoints, memory_rows: memoryRows, on_disk: null },
  };
}

module.exports = { appendRun, lifePids, LIFE_CLAIMING_STATES, attach, end, getRun, listRuns, writeWorker, getWorker, listWorkers, forgetWorker, decorate, setPaused, setEmbedderMode, setModelFallback, appendRunRow: appendRun };
