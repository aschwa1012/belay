'use strict';
const CE = require('./cost-estimate.cjs');
// status.cjs — the truth ladder (api.md §4, ADR 0005 §6). Status is not a word: six rungs, each naming
// what established it, and a dead system is a valid answer.
//
// Budget: under 100 ms in-process with no owner alive, creating no file in the data dir, and nothing
// reachable from here may require the embedder module. The pipe is only dialled when the lock names a
// pid that is actually alive, so the common dead case costs two stats and a pid check.

const fs = require('node:fs');
const path = require('node:path');
const rows = require('./rows.cjs');
const { pidAlive, readOwnerLock, pipeName } = require('./lock.cjs');
const { ping } = require('./ping.cjs');
const unresponsive = require('./unresponsive.cjs');
const { metaGet } = require('./schema-stamp.cjs');
const { count: unembeddedCount } = require('./notes-unembedded.cjs');
const { count: heldCount } = require('./notes-held.cjs');

const RESPONSIVE_WINDOW_MS = 300000; // the run's silent_after_ms overrides it; the same default as the silent-worker check (src/run/silent-worker.cjs, not required here: a read loads no run module)
const OWNER_PING_TIMEOUT_MS = 300;
const OWNER_REPING_MS = 1500; // a ping that timed out on a loaded host may be answered by a second, longer request
const WATCHED = new Set(['starting', 'running']);
// A row in one of these states is written only after its process is gone (one known exception: a failed start whose kill did not
// land, src/run/start-fail.cjs), so its recorded pid is a number nobody holds, which the operating system may have handed to an
// unrelated process: a bare pid check proves nothing. `idle` is deliberately not in the set: a Codex worker's row reads `idle` at
// turn.completed, before `codex exec` has exited, so an idle row keeps the pid check. This read has no adapter handle to consult.
const NO_PROCESS_STATES = new Set(['dead', 'stopped', 'paused']);
const rowPidAlive = (w) => !NO_PROCESS_STATES.has(w.state) && pidAlive(w.pid);

async function get(E, caller, args = {}) {
  const t0 = Date.now();
  const dataDir = E.dataDir;
  // build step 4a: a read may name any run (identity binds writes, not reads); with no run_id the
  // caller asks about the run it was opened with, exactly as before this step.
  const runId = args.run_id != null ? String(args.run_id) : caller.run_id;
  const rungs = [];
  const rung = (name, established, by, detail, since) => {
    rungs.push({ rung: name, established, by, ms: Date.now() - since, detail });
    return established;
  };

  // 1. configured
  let s1 = Date.now(), isDir = false, dirDetail;
  try { const st = fs.statSync(dataDir); isDir = st.isDirectory(); dirDetail = { path: dataDir, is_directory: isDir }; }
  catch (e) { dirDetail = { path: dataDir, error: e.code || e.message }; }
  const configured = rung('configured', isDir, `stat ${dataDir}`, dirDetail, s1);

  // 2. store-present
  let s2 = Date.now(), storePresent = false, storeDetail;
  const dbPath = path.join(dataDir, 'memory.db');
  try { const st = fs.statSync(dbPath); storePresent = true; storeDetail = { path: dbPath, bytes: st.size, mtime: st.mtimeMs }; }
  catch (e) { storeDetail = { path: dbPath, error: e.code || e.message }; }
  const storeRung = rung('store-present', storePresent, `stat ${dbPath}`, storeDetail, s2);

  // 3. owner-alive: the lock's pid must be alive AND a bounded request must be answered. Both facts
  //    are reported, because a live pid whose pipe never answers is exactly the wedged case.
  let s3 = Date.now(), ownerAlive = false, ownerDetail, ownerBy;
  if (E.owner) {
    ownerAlive = true;
    // build step 4a, amendment A3: this engine belongs to the owner process, and serves both this
    // process's own in-process calls and every request that reaches it over the pipe (src/core/owner.cjs
    // dispatches both into the same Engine). caller.pid is not validated by engine.cjs, so it is trusted
    // only when it is a finite number; when it differs from this process's own pid, the request truly
    // crossed the pipe and the rung must say so to the caller that made it, not relay the owner's own
    // trivial self-view. caller.pid absent, or equal to process.pid, is the in-process case unchanged.
    const callerPid = typeof caller.pid === 'number' && Number.isFinite(caller.pid) ? caller.pid : null;
    if (callerPid !== null && callerPid !== process.pid) {
      ownerBy = `owner pid ${process.pid} answered this request over ${E.owner.pipe} for caller pid ${callerPid} (the caller's bounded round trip is the ping)`;
      ownerDetail = {
        pid: process.pid, pid_alive: true, pipe: E.owner.pipe, listening: E.owner.listening !== false,
        answered: true, established_by: 'answered over the pipe', caller_pid: callerPid, ping_ms: null,
      };
    } else {
      ownerBy = 'this process is the owner (in-process call, no pipe round trip)';
      ownerDetail = { pid: process.pid, pid_alive: true, pipe: E.owner.pipe, listening: E.owner.listening !== false, answered: true, established_by: 'in-process' };
    }
  } else {
    const lock = readOwnerLock(dataDir);
    const alive = !!(lock && pidAlive(lock.pid));
    // A lock that says `listening: false` names an owner between winning the lock and reaching listen.
    // Its pid is alive and its pipe does not exist yet; pinging it would only spend the budget proving
    // what the lock already said, and a starting owner is not an owner that answers.
    const starting = !!(lock && lock.listening === false);
    let answered = null, pingMs = null, reason = null, timedOut = false, repinged = false; // timedOut: the pipe took the request and nothing answered (invariant 7's wedged case); a missing pipe is not that
    const mark = alive && !starting ? unresponsive.get(lock.pipe || pipeName(dataDir), lock.pid) : null;
    if (alive && starting) { answered = false; reason = 'the owner holds the lock but has not started listening yet'; }
    else if (mark) { answered = false; timedOut = true; reason = unresponsive.describeStatus(mark); } // a mark is set only by an answer or dial that timed out
    else if (alive) {
      let r = await ping(dataDir, OWNER_PING_TIMEOUT_MS);
      if (!r.ok && r.code === 'E_TIMEOUT' && pidAlive(lock.pid)) { repinged = true; r = await ping(dataDir, OWNER_REPING_MS); } // one more, longer, only when the first timed out: a missing pipe (ENOENT) says the lock is stale, and asking again helps nothing
      answered = r.ok; pingMs = r.ms; reason = r.ok ? null : r.reason; timedOut = !r.ok && r.code === 'E_TIMEOUT';
    }
    ownerAlive = alive && answered === true;
    ownerBy = alive
      ? (starting
        ? 'owner.lock pid check plus the lock\'s own listening marker, which says the pipe is not up yet'
        : mark ? `owner.lock pid check; ${unresponsive.describeStatus(mark)}; pid ${lock.pid} is alive and took the request without answering (slow under load, or wedged), so the owner is not established (not stopped)`
        : `owner.lock pid check plus a bounded ping over ${pipeName(dataDir)} (${OWNER_PING_TIMEOUT_MS} ms${repinged ? `, then ${OWNER_REPING_MS} ms` : ''})${answered === false ? `; ${timedOut ? `pid ${lock.pid} is alive and took the request without answering either (${reason}): slow under load, or wedged, so the owner is not established` : `no owner listens on its pipe (${reason}): the lock is stale or its pid was reused`}` : ''}`)
      : (lock ? 'owner.lock read plus a pid check' : 'no owner.lock in the data dir');
    ownerDetail = { pid: lock ? lock.pid : null, pid_alive: alive, pipe: lock ? lock.pipe : pipeName(dataDir), listening: lock ? lock.listening !== false : null, answered, ping_ms: pingMs, reason, timed_out: timedOut };
  }
  rung('owner-alive', ownerAlive, ownerBy, ownerDetail, s3);

  // 4. run-alive
  let s4 = Date.now();
  const runRow = rows.current(E.store, 'run', runId);
  const runAdapterAlive = !!(runRow && runRow.ended_at == null && pidAlive(runRow.adapter_pid));
  rung('run-alive', runAdapterAlive, runRow ? 'current run row plus a pid check on its adapter_pid' : `no run row for ${runId}`, runRow
    ? { run_id: runRow.id, epoch: runRow.epoch, adapter_pid: runRow.adapter_pid, adapter_pid_alive: pidAlive(runRow.adapter_pid), ended_at: runRow.ended_at, exit_reason: runRow.exit_reason }
    : { run_id: runId, present: false }, s4);

  // 5. worker-alive
  let s5 = Date.now();
  // The store keeps the workers of every run: only those of the run shown are judged and listed (a row with no run id stays), the
  // rest are counted. With no row for the run asked about there is nothing to narrow by, so all are.
  const everyWorker = rows.currentAll(E.store, 'worker');
  const ofThisRun = (w) => !runRow || w.run_id == null || w.run_id === runRow.id;
  const allWorkers = everyWorker.filter(ofThisRun);
  const others = everyWorker.filter(w => !ofThisRun(w) && w.state !== 'forgotten');
  const watched = allWorkers.filter(w => WATCHED.has(w.state));
  const workerFacts = watched.map(w => ({ id: w.id, state: w.state, pid: w.pid, pid_alive: pidAlive(w.pid) }));
  const workersAlive = workerFacts.every(w => w.pid_alive);
  rung('worker-alive', workersAlive, `per-worker pid check on every current row ${runRow ? 'of this run ' : ''}in starting or running`,
    { checked: workerFacts.length, workers: workerFacts }, s5);

  // 6. worker-responsive
  let s6 = Date.now();
  const windowMs = runRow && runRow.silent_after_ms > 0 ? runRow.silent_after_ms : RESPONSIVE_WINDOW_MS;
  const liveTask = (id) => { if (!storePresent) return null; const l = rows.leasesHeldBy(E.store, id); return l.length ? l[0].task_id : null; }; // an unreleased, unexpired lease only: a worker that handed back owes nothing
  const respFacts = watched.map(w => {
    const p = path.join(dataDir, 'workers', w.id, 'stream.jsonl');
    let age = null, present = false;
    try { age = Date.now() - fs.statSync(p).mtimeMs; present = true; } catch { /* no stream yet */ }
    // Only a worker that owes work is held to the window. It owes work when belay started its turn (row mid_turn), while it starts, or when its
    // own stream says a turn is open (a turn Claude Code started itself is written to the row too, at once, by the run manager; the stream
    // is a second source for a row that has not caught up). The stream is read only for a worker whose stream has been quiet longer than the window, which is the only case the answer changes.
    let owes = !!w.mid_turn || w.state === 'starting', owes_by = owes ? (w.mid_turn ? 'row mid_turn' : 'state starting') : null;
    if (!owes && present && age > windowMs) {
      try { if (require('./stream-doing.cjs').read(p).turn === 'in_turn') { owes = true; owes_by = 'its stream: a turn is open'; } } catch { /* unreadable: not owing */ }
    }
    const holds_task = owes ? null : liveTask(w.id);
    return { id: w.id, stream_present: present, last_event_age_ms: age === null ? null : Math.round(age), owes_work: owes, ...(owes_by ? { owes_work_by: owes_by } : {}), ...(!owes ? { holds_task } : {}), responsive: !owes || (present && age <= windowMs) };
  });
  const responsive = respFacts.every(w => w.responsive);
  const quiet = respFacts.filter(w => !w.owes_work);
  const owing = quiet.filter(w => w.holds_task).length;
  rung('worker-responsive', responsive, `workers/<id>/stream.jsonl mtime age within ${windowMs} ms, for each worker that owes work (row mid_turn or starting, or its stream shows an open turn)${quiet.length ? `; ${quiet.length} worker${quiet.length === 1 ? ' is' : 's are'} between turns, not working now${owing ? ` (${owing} hold${owing === 1 ? 's' : ''} a task and owe${owing === 1 ? 's' : ''} its hand-back)` : ''}` : ''}` + (args.deep ? ' (deep substrate probe is out of scope this session)' : ''),
    { checked: respFacts.length, window_ms: windowMs, idle_between_turns: quiet.length, workers: respFacts }, s6);

  const firstFour = configured && storeRung && ownerAlive && runAdapterAlive;
  // An owner whose pid is alive and whose pipe took the request without answering (E_TIMEOUT: slow under load, or wedged; a ping can time out on a loaded host while the owner is
  // alive) is not shown as stopped: the verdict is degraded and the owner rung names why. No pipe at all (ENOENT: a stale lock, a reused pid) and a dead pid stay stopped.
  const ownerSilent = !ownerAlive && !!ownerDetail && ownerDetail.pid_alive === true && ownerDetail.timed_out === true;
  const verdict = !firstFour ? ((configured && storeRung && runAdapterAlive && ownerSilent) ? 'degraded' : 'stopped') : (workersAlive && responsive ? 'alive' : 'degraded');

  // G3 follow-up: the stamp of the store this engine already holds open (the owner's, or a read's
  // throwaway copy). Two primary-key selects on an open handle; nothing is opened, written or imported.
  // No store file: `store` is null (a read's copy self-heals a throwaway store, which says nothing about
  // the data dir). A store with no stamp predates G3: `{ schema_version: null, written_by: null }`.
  let store = null;
  if (storePresent) {
    try {
      const v = metaGet(E.store.db, 'schema_version');
      store = { schema_version: v === null ? null : Number(v), written_by: metaGet(E.store.db, 'written_by') };
    } catch { /* a handle that cannot answer reports null, never a guess */ }
  }

  // Notes stored without a vector (on_embedder_failure keyword). Nothing embeds them but `belay memory embed`; a plain read
  // of the rows already open, none when the store is absent.
  const notesUnembedded = storePresent ? unembeddedCount(E.store) : { total: 0, by_project: {}, newest_at: null };

  // Notes held for the on-demand Opus archive reviewer (a hold of any kind): a plain read, none when the store is absent.
  const notesHeld = storePresent ? heldCount(E.store) : { total: 0, by_project: {}, oldest_age_runs: 0 };

  const inFlightPub = runRow ? require('./run-budget.cjs').publishedInFlight(runRow) : null; // the figures the run process published; no stream is read
  const tasksDone = storePresent ? rows.tasksDoneBy(E.store, runId) : new Map(); // the tasks each worker last held that are done
  const workerTasks = storePresent ? rows.workerTasks(E.store) : new Map(); // the row's task_id is spawn-only; the lease holds the current one
  const serves = new Map(); // worker id -> the `share` label of the plans it is the plan-spawned reviewer for (review-share.cjs)
  if (storePresent && runRow) for (const [label, s] of require('./review-share.cjs').serving(E.store, runRow.id)) serves.set(s.worker, label);
  return {
    verdict,
    data_dir: dataDir,
    store,
    notes_unembedded: notesUnembedded,
    notes_held: notesHeld,
    established_by: E.owner ? 'owner' : E.establishedBy,
    ms: Date.now() - t0,
    ...(storePresent && runRow ? require('./status-plans.cjs').plansOf(E, runRow.id) : {}), // ADR 0071 decision 5: the plan of each task that has one
    ...(storePresent && runRow && caller.role !== 'worker' ? ((mc) => (mc ? { merge_checks: mc } : {}))(require('./merge-checks-log.cjs').statusOf(E, runRow)) : {}), // the run's merge checks, how often they changed and the last change (absent for a run that never had any)
    ...(storePresent && runRow && caller.role !== 'worker' ? require('./done-log.cjs').statusOf(E, runRow.id, { full: args.done_full === true }) : {}), // the result the done wake summarised, once the run has been told it is done
    ...(storePresent && runRow && !require('./unchecked-reader.cjs').isRunWorker(caller) ? require('./policy-log.cjs').statusOf(E, runRow.id) : {}), // 0.4.0: the newest policy steps and the count; no key for a run with none, and none for a run's worker (it holds no plan either)
    rungs,
    // Fix round: reuse runAdapterAlive (the run-alive rung's own fact) so this can't drift from it.
    run: runRow
      ? { id: runRow.id, epoch: runRow.epoch, adapter_pid: runRow.adapter_pid, alive: runAdapterAlive, ended_at: runRow.ended_at, exit_reason: runRow.exit_reason, paused_at: runRow.paused_at == null ? null : runRow.paused_at, paused_by: runRow.paused_by == null ? null : runRow.paused_by, ...(runRow.orch_model_fallback ? { orch_model_fallback: runRow.orch_model_fallback } : {}), ...(runRow.api_billing ? { api_billing: runRow.api_billing } : {}), ...(runRow.background_hold && runAdapterAlive && runRow.paused_at == null ? { background_hold: runRow.background_hold } : {}), ...embedBoundsOf(E, runRow.id), ...(runRow.budget_usd != null ? { budget: require('./run-budget.cjs').statusBlock(E, runRow) } : {}) }
      : null,
    // build step 6b: a forgotten row is hidden here too, the same rule worker.list's default carries.
    workers: allWorkers.filter(w => w.state !== 'forgotten').map(w => ({
      id: w.id, run_id: w.run_id, substrate: w.substrate, ...(w.agent_type ? { agent_type: w.agent_type } : {}), tasks_done: tasksDone.get(w.id) || 0, state: w.state, pid: w.pid, pid_alive: rowPidAlive(w),
      session_id: w.session_id, task_id: workerTasks.has(w.id) ? workerTasks.get(w.id) : w.task_id,
      last_event_age_ms: w.last_event_at == null ? null : Date.now() - Number(w.last_event_at),
      turns: w.turns, input_tokens: w.input_tokens, output_tokens: w.output_tokens, ...(w.substrate === 'codex' ? { cache_read_tokens: w.cache_read_tokens } : {}), cost_usd: w.substrate === 'codex' ? null : w.cost_usd, ...CE.statusFigures(w), ...require('./inflight-cost.cjs').workerFigures(inFlightPub, w),
      // build step 4a: status.get's own projection lacked these two, though worker.list carried both.
      mid_turn: w.mid_turn, death_established_by: w.death_established_by, stopped_by: w.stopped_by == null ? null : w.stopped_by, ...(w.silent_since != null && w.state === 'running' ? { silent_since: w.silent_since, silent_kind: w.silent_kind || null } : {}),
      ...(w.model_fallback ? { model_fallback: w.model_fallback } : {}),
      ...(w.turn_error ? { turn_error: w.turn_error } : {}),
      ...(w.surface && w.surface.hooks_off ? { hooks_off: w.surface.hooks_off } : {}), // its settings switch all hooks off, and belay's guard with them
      ...(w.api_key_source && w.api_key_source !== 'none' ? { api_key_source: w.api_key_source } : {}), // billed to a key the user opted in to: said on the row, never silent
      ...(serves.has(w.id) ? { serves: serves.get(w.id) } : {}),
    })),
    ...(others.length ? { other_workers: otherWorkers(others) } : {}), // rows of other runs, not judged above
  };
}

// The workers of other runs as a count, and by name those whose recorded pid is in use (at most OTHER_LIVE_MAX): one a crashed run left
// behind may still be running, and nothing else names it. A bare pid check: the number may since belong to another process.
const OTHER_LIVE_MAX = 5;
function otherWorkers(others) {
  const live = others.filter(rowPidAlive);
  return { count: others.length, alive: live.length, ...(live.length ? { live: live.slice(0, OTHER_LIVE_MAX).map(w => ({ id: w.id, run_id: w.run_id, pid: w.pid })) } : {}) };
}

// The index-query embeds of this run that hit their bound (memory.embedQuery writes an `embed_bound` event for each call in which
// one did), so a slow embedder shows at run level. Present only when there are any; a store with no such table says nothing.
function embedBoundsOf(E, runId) {
  try {
    const count = (kind) => E.store.p("SELECT COUNT(*) AS n FROM memory_event WHERE run_id = ? AND kind = ?").get(runId, kind).n;
    const n = count('embed_bound'), i = count('index_bound');
    return { ...(n > 0 ? { embed_bounds: n } : {}), ...(i > 0 ? { index_bounds: i } : {}) };
  } catch { return {}; }
}

module.exports = { get, RESPONSIVE_WINDOW_MS, OWNER_PING_TIMEOUT_MS };
