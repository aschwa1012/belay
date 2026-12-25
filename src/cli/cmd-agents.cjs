'use strict';
// cmd-agents.cjs — ADR 0036 decisions 5a and 5b, build step U1. Mode R: run.list, worker.list and
// task.list (store reads through the core's copy-then-read path), plus a bounded read of the tail of
// each agent's own stream. One row for the orchestrator and one per worker of the run, then the run
// cost meter as the footer.
//
// Context in use is the last assistant message's usage in the agent's stream: input_tokens +
// cache_read_input_tokens + cache_creation_input_tokens. The window is the latest `result` line's
// modelUsage.<model>.contextWindow. Both are the substrate's own figures; nothing is hard-coded and
// nothing is self-reported. No window yet: the tokens are shown and the window is `window unknown`.
//
// Cost. A `result` line's total_cost_usd is CUMULATIVE for the session, not per turn. Evidence, from
// the recorded streams of long-lived `-p --input-format stream-json` processes
//: total_cost_usd
// runs 0.0050, 0.1747, 0.3102, 0.4487, ... 1.4325, rising every turn, while `usage.output_tokens` is
// the per-turn figure (25 each) and modelUsage.<model>.outputTokens, which is cumulative, runs 4, 29,
// 54, 79 ... 2044 and equals the running sum of those per-turn figures; modelUsage.<model>.costUSD
// equals total_cost_usd on every line. The meter therefore reads the LATEST result line and never sums
// across them. A restarted orchestrator process starts its own count, so after a restart the figure is
// that process's alone until `run.end` writes the run row's orch_cost_usd, which wins when set. What the orchestrators of a
// carried-on run's earlier lives cost (run.list orch_earlier) is added last, by addEarlier.

const C = require('./config.cjs');
const P = require('./panel-common.cjs');
const { openCore } = require('../core/index.cjs');
const { WORKER_STATES } = require('../core/schema.cjs');
const D = require('./agents-derive.cjs');
const HC = require('../core/hard-cap.cjs');
const { stallAge } = require('./cmd-notices.cjs');
const TU = require('./transcript-usage.cjs');
const RL = require('../core/run-lives.cjs');

const USAGE = 'usage: belay agents [run-id] [--dir <orchestrator_dir>] [--data <dir>] [--json]\n';
const { scanTail, contextOf, streamPathOf, TAIL_MAX_BYTES } = require('./agents-scan.cjs'); // the stream tail read, shared with the orchestrator's status tool

function usageError(message) {
  return { code: 2, text: `belay agents: ${message}\n\n${USAGE}`, json: { error: message } };
}

function parseArgs(argv) {
  let dir = null;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir') {
      const raw = argv[i += 1];
      if (raw === undefined || raw.startsWith('-')) return { error: '--dir needs a directory' };
      dir = raw; continue;
    }
    if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    rest.push(a);
  }
  if (rest.length > 1) return { error: `belay agents takes zero or one argument, a run id; got ${rest.length}` };
  if (rest.length === 1 && rest[0] === '') return { error: 'the run id is an empty string' };
  return { runId: rest[0], dir };
}

const nn = (x) => (x === undefined ? null : x);

// ---- rows ----------------------------------------------------------------------------------------

const ORCH_ROW_COST = 'run row orch_cost_usd, written by run.end';
const ORCH_STREAM_COST = 'latest stream result line total_cost_usd, cumulative for the orchestrator process';

// run.end can write orch_cost_usd 0 with orch_turns 0 when the orchestrator was stopped mid-turn with no
// result line (src/run/orchestrator-usage.cjs): zero turns is a cost that was never recorded.
function orchestratorRow(run, streamPath, now = Date.now()) {
  const scan = scanTail(streamPath);
  const ctx = contextOf(scan);
  const total = scan.result && typeof scan.result.total_cost_usd === 'number' && (!run.orch_earlier || RL.ofThisLife(scan, run.orch_since)) ? scan.result.total_cost_usd : null; // the stream file goes on over the lives of a run that was carried on: an earlier orchestrator's last line is in orch_earlier already
  const rowCost = run.orch_cost_usd != null && !(run.orch_turns != null && Number(run.orch_turns) === 0) ? Number(run.orch_cost_usd) : null;
  const state = run.ended_at != null ? 'ended' : (run.paused_at != null ? 'paused' : (run.alive ? 'alive' : 'not alive'));
  return {
    id: 'orchestrator', role: 'orchestrator', role_source: 'run row', substrate: 'claude-code',
    model: run.orch_model != null ? run.orch_model : ctx.model_seen, model_seen: ctx.model_seen, effort: nn(run.orch_effort_requested), effort_is: 'requested',
    state, context_tokens: ctx.context_tokens, context_window: ctx.context_window, context_pct: ctx.context_pct,
    window_source: ctx.context_window != null ? 'own result line' : null,
    cost_usd: rowCost != null ? rowCost : total,
    cost_source: rowCost != null ? ORCH_ROW_COST : (total != null ? ORCH_STREAM_COST : null),
    pid: nn(run.orchestrator_pid), permission_mode: null, claude_code_version: null, // the run row records neither
    ...(run.orch_model_fallback ? { model_fallback: run.orch_model_fallback } : {}),
    ...D.orchestratorDisplay(run, scan, now), task: null, cache: D.cacheOf(scan, now),
    stream_path: streamPath, stream_exists: scan.exists, stream_error: scan.error, result_ts_ms: scan.result_ts_ms,
  };
}

// An interactive orchestrator writes no stream: its usage is read from its session transcript (transcript-usage.cjs).
// Only when its stream gave nothing. The dollar figure is an estimate from that transcript and exists only for a
// model with a rate; otherwise the tokens are shown and the cost stays null with the reason in cost_source.
function fillFromTranscript(orch, orchDir, run, opts = {}) {
  if (orch.context_tokens != null || orch.cost_usd != null) return;
  const { file, refused } = TU.sessionFileOf(orchDir, run, opts);
  if (!file) { if (refused.length) orch.cost_note = `session transcript not read: ${refused[0]}`; return; }
  const u = TU.readUsage(file, undefined, opts);
  if (u.refused) { orch.cost_note = `session transcript not read: ${u.refused}`; return; }
  orch.transcript_path = file;
  if (!u.exists || !u.messages) return;
  orch.transcript_usage = { tokens: u.tokens, messages: u.messages };
  // The same rule as a worker's stream (D.cacheOf), over the transcript: its latest message and latest cache-write split.
  const fl = u.last_first_line;
  orch.cache = D.cacheOf({ exists: true, bytes_read: u.bytes_read, first_assistant: fl, assistant: fl, split: u.split }, Number.isFinite(opts.now) ? opts.now : Date.now());
  orch.cache.ttl_established_by = u.split
    ? `${orch.cache.ttl_established_by} of the session transcript ${file}`
    : `no assistant line of the session transcript ${file} has a non-zero message.usage.cache_creation split; the lifetime is not assumed`;
  orch.context_tokens = u.context_tokens;
  if (u.model_seen) { orch.model_seen = u.model_seen; if (orch.model == null) orch.model = u.model_seen; }
  if (u.effort_seen && u.effort_seen !== orch.effort) { orch.effort = u.effort_seen; orch.effort_is = 'session transcript'; } // the level it runs at, when that is not the one asked for
  require('./agents-cost.cjs').applyTranscriptCost(orch, u);
}

// An orchestrator with tokens and no result line of its own (the run is live: one turn, no result yet)
// takes the window from the latest result line of another agent of the run that ran the SAME model.
// Never from a different model, and never estimated: otherwise the window stays unknown.
function borrowWindow(orch, workers) {
  if (orch.context_tokens == null || orch.context_window != null || !orch.model_seen) return;
  const donors = workers.filter((w) => w.context_window != null && w.model_seen === orch.model_seen);
  if (!donors.length) return;
  const donor = donors.reduce((best, w) => ((w.result_ts_ms ?? -1) > (best.result_ts_ms ?? -1) ? w : best));
  orch.context_window = donor.context_window;
  orch.context_pct = Math.round((orch.context_tokens / orch.context_window) * 1000) / 10;
  orch.window_source = `result line of worker ${donor.id} (same model)`;
}

// A worker's role is what its row or task tells: a worker holding a review task (acceptance.verdict
// true, ADR 0025) is a reviewer; the row has no role column, so every other worker is null.
function roleOf(task) {
  if (task && task.acceptance && task.acceptance.verdict === true) return { role: 'reviewer', role_source: `task ${task.id} acceptance.verdict` };
  return { role: null, role_source: null };
}

function workerRow(w, tasksById, dataDir, { now, pending, leaseTaskOf = new Map(), inFlight = null, doingBytes = null }) {
  const claude = w.substrate === 'claude-code';
  const streamPath = streamPathOf(dataDir, w.id);
  // A Codex stream is not Claude Code's: what it carries is not parsed here, so its context is not recorded.
  const scan = claude && streamPath ? scanTail(streamPath) : { exists: false, result: null, result_ts_ms: null, error: null, skipped: claude ? 'no stream path for this worker id' : 'a Codex stream is not Claude Code\'s and is not parsed' };
  const ctx = contextOf(scan);
  const WC = require('../core/worker-cost.cjs');
  const rowCost = WC.reported(w); // a Codex row's cost is not reported, whatever an older row holds
  return {
    id: w.id, ...require('./agents-cost.cjs').roleFor(w, w.task_id ? tasksById.get(w.task_id) : null), substrate: nn(w.substrate),
    task: D.currentTask(w, tasksById, leaseTaskOf),
    pid: nn(w.pid), started_at_ms: nn(w.started_at), exited_at_ms: nn(w.exited_at), permission_mode: nn(w.permission_mode_effective), permission_mode_is: 'effective', claude_code_version: nn(w.claude_code_version),
    model: w.model != null ? w.model : ctx.model_seen, model_seen: ctx.model_seen, effort: nn(w.effort_requested), effort_is: 'requested',
    ...(w.model_fallback ? { model_fallback: w.model_fallback } : {}),
    ...(w.api_key_source && w.api_key_source !== 'none' ? { api_key_source: w.api_key_source } : {}), // billed to a key the user opted in to (belay run --allow-api-key); a subscription row (none) adds nothing
    state: nn(w.state), ...(w.stopped_by ? { stopped_by: w.stopped_by } : {}), context_tokens: ctx.context_tokens, context_window: ctx.context_window, context_pct: ctx.context_pct,
    window_source: ctx.context_window != null ? 'own result line' : null,
    cost_estimated: !!w.cost_source, cost_usd: rowCost, ...(WC.note(w) ? { cost_note: WC.note(w) } : {}), cost_source: rowCost == null ? null : 'worker row cost_usd', ...estimatedCost(w, rowCost), ...require('../core/inflight-cost.cjs').workerFigures(inFlight, w),
    ...D.workerDisplay(w, { pending: pending.has(w.id), stall: stallAge(w, dataDir, now), now }), cache: D.cacheOf(scan, now), ...require('./belay-facts.cjs').doingOf(w, streamPath, now, doingBytes),
    stream_path: streamPath, stream_exists: !!scan.exists, stream_error: scan.error, result_ts_ms: scan.result_ts_ms,
  };
}

// A worker's current task is the one whose unreleased lease it holds; the newest grant wins.
function leaseTasksOf(tasks) {
  const out = new Map();
  for (const t of tasks) {
    const l = t.lease;
    if (!l || l.holder_role !== 'worker' || !l.holder) continue;
    const cur = out.get(l.holder);
    if (!cur || Number(l.granted_at) > Number(cur.lease.granted_at)) out.set(l.holder, t);
  }
  return out;
}

// The run's task count, of the tasks that can still finish: a cancelled task never will, and neither will a review that refuted its work once a fix of that
// work has held (`review` is the core's view of where the work stands with its reviewers). Until then the refuted review counts, so the count never reads full too early.
function taskCount(tasks, tasksById = new Map(tasks.map((t) => [t.id, t]))) {
  const RS = require('../core/review-state.cjs');
  const settled = (id) => { const w = tasksById.get(id); return !!w && (w.state === 'cancelled' || !!(w.review && w.review.state === 'holds')); };
  const open = tasks.filter((t) => t.state !== 'cancelled' && !(RS.isReview(t) && RS.verdictOf(t) === 'refuted' && (t.depends_on || []).length && t.depends_on.every(settled)));
  return { done: open.filter((t) => t.state === 'done').length, total: open.length };
}

// The estimate for messages no result line reported, beside the reported cost and never inside it.
function estimatedCost(w, rowCost) {
  const e = w.cost_estimate && typeof w.cost_estimate === 'object' ? w.cost_estimate : null;
  const est = e && typeof e.usd === 'number' ? e.usd : null;
  return {
    cost_estimated_usd: est, cost_estimated_source: w.cost_source ? 'estimated from the worker stream: messages no result line reported' : null,
    cost_estimated_unpriced_models: e && Array.isArray(e.unpriced_models) ? e.unpriced_models : [],
    cost_estimate_truncated: !!(e && e.truncated), cost_estimate_empty: !!(e && e.truncated && !e.messages),
    cost_combined_usd: rowCost == null && est == null ? null : (rowCost || 0) + (est || 0),
  };
}

function footerOf(agents) {
  const costed = agents.filter((a) => a.cost_usd != null);
  const stamped = agents.map((a) => a.result_ts_ms).filter((t) => t != null);
  const atLeast = agents.some((a) => a.cost_earlier && (a.cost_earlier.at_least || a.cost_session_usd == null)); // a carried-on run with a session not known, cut short or not recorded yet
  return {
    agents: agents.length, ...(atLeast ? { cost_at_least: true } : {}),
    total_cost_usd: costed.length ? costed.reduce((s, a) => s + a.cost_usd, 0) : null,
    cost_not_recorded: agents.length - costed.length,
    cost_partial: atLeast || agents.some((a) => a.cost_partial || (a.cost_unpriced_text && a.cost_usd != null)),
    unpriced_text: agents.map((a) => a.cost_unpriced_text).filter(Boolean).join('; ') || null,
    total_in_flight_usd: agents.some((a) => a.cost_in_flight_usd != null) ? agents.reduce((n, a) => n + (a.cost_in_flight_usd || 0), 0) : null,
    cost_estimated_agents: agents.filter((a) => a.cost_estimated).length,
    total_cost_estimated_usd: agents.some((a) => a.cost_estimated_usd != null) ? agents.reduce((s, a) => s + (a.cost_estimated_usd || 0), 0) : null,
    total_cost_combined_usd: agents.some((a) => a.cost_combined_usd != null || a.cost_usd != null) ? agents.reduce((s, a) => s + (a.cost_combined_usd ?? a.cost_usd ?? 0), 0) : null, // an agent with no estimate counts its reported cost: the orchestrator has no estimate and is still part of the total
    as_of_ms: stamped.length ? Math.max(...stamped) : null,
    as_of_source: 'timestamp of the last stream line before the newest result line counted; a result line carries none of its own',
    highest_context_pct: agents.reduce((m, a) => (a.context_pct != null && (m == null || a.context_pct > m) ? a.context_pct : m), null),
  };
}

// ---- text ----------------------------------------------------------------------------------------

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function contextText(a) {
  if (a.stream_error) return `context not recorded (stream error ${P.v(a.stream_error, 40)})`;
  if (a.context_tokens == null) return a.state === 'starting' ? 'context not yet known (starting)' : 'context not recorded';
  if (a.context_window == null) return `context ${grouped(a.context_tokens)} tokens`; // no window to show: none was reported, and belay keeps no table of them
  return `context ${grouped(a.context_tokens)} of ${grouped(a.context_window)} tokens (${a.context_pct}%${a.window_source && a.window_source !== 'own result line' ? `, window from ${P.v(a.window_source, 60)}` : ''})`;
}

function renderText(rc) {
  const lines = [];
  for (const a of rc.agents) {
    const task = a.task ? `${P.v(a.task.id, 40)}${a.task.title ? ` ${P.v(a.task.title, 40)}` : ''}` : '-';
    const head = `${P.v(a.id, 40)}${a.role != null ? `  role ${P.v(a.role, 20)}` : ''}  model ${a.model == null && a.state === 'starting' ? 'not yet known (starting)' : P.v(a.model, 40)}${a.effort != null ? `  effort ${P.v(a.effort, 10)}` : ''}  state ${P.v(a.state, 12)}${a.role === 'orchestrator' && a.display_state === 'unknown' && a.state === 'alive' ? '' : `  display ${P.v(a.display_state, 12)}`}${a.silent_for_ms != null ? `  silent ${a.silent_for_ms >= 120000 ? `${Math.floor(a.silent_for_ms / 60000)} min` : `${Math.round(a.silent_for_ms / 1000)} s`}` : ''}`; // an interactive orchestrator has no stream to derive a display from: its display is left out, not printed as unknown // a field belay has no value for is left out, not printed as not recorded
    lines.push(...P.wrapLine('', head));
    if (a.model_fallback) lines.push(...P.wrapLine('  ', require('../core/model-switch.cjs').line('', a.model_fallback)));
    if (a.api_key_source) lines.push(...P.wrapLine('  ', `billing: an API key (apiKeySource ${P.v(a.api_key_source, 40)}), not the subscription`));
    lines.push(...P.wrapLine('  ', `task ${task}  cache ${D.cacheText(a.cache)}`));
    const cost = a.cost_usd == null ? (a.cost_unpriced_text ? `cost not priced (${a.cost_unpriced_text})` : a.cost_note ? `cost not priced (${P.v(a.cost_note, 80)})` : 'cost not recorded') : `cost ${P.money(a.cost_usd)} (${a.cost_source})${a.cost_unpriced_text ? ` partial: ${a.cost_unpriced_text}` : ''}`;
    const estNote = a.cost_estimate_empty ? ' (not estimated: stream tail over 16 MB)' : a.cost_estimated ? ` + ${a.cost_estimated_usd == null ? 'not priced' : P.money(a.cost_estimated_usd)} estimated (${a.cost_estimated_source}${a.cost_estimate_truncated ? ', truncated' : ''}${a.cost_estimated_unpriced_models && a.cost_estimated_unpriced_models.length ? `, partial: no rate for ${a.cost_estimated_unpriced_models.join(', ')}` : ''}) = ${P.money(a.cost_combined_usd)}` : '';
    const flNote = a.cost_in_flight_usd != null ? ` + ${P.money(a.cost_in_flight_usd)} ${a.cost_in_flight_source}${a.cost_in_flight_partial ? ` (partial: ${a.cost_in_flight_partial_why || 'stream not yet read to its end'})` : ''}` : '';
    lines.push(...P.wrapLine('  ', `${contextText(a)}  ${cost}${estNote}${flNote}`));
    lines.push(...require('./belay-facts.cjs').doingLines(a));
  }
  if (rc.agents.length && require('./belay-facts.cjs').pausedLine(rc)) lines.push(require('./belay-facts.cjs').pausedLine(rc));
  if (rc.agents.length && require('./belay-facts.cjs').textOf(rc.belay)) lines.push(require('./belay-facts.cjs').textOf(rc.belay));
  if (!rc.agents.length) return '(no agents)\n';
  const f = rc.footer;
  const total = f.total_cost_usd == null ? 'not recorded' : `${f.cost_at_least ? 'at least ' : ''}${P.money(f.total_cost_usd)}`;
  lines.push(`run cost ${total}${f.unpriced_text ? ` (partial: ${f.unpriced_text})` : ''}${f.total_in_flight_usd != null ? ` + ${P.money(f.total_in_flight_usd)} in flight (estimate)` : ''}${f.cost_estimated_agents ? ' reported' : ''} over ${f.agents} agents, ${f.cost_not_recorded} with cost not recorded${f.cost_estimated_agents ? `, ${f.cost_estimated_agents} with an estimate from the stream (${f.total_cost_estimated_usd == null ? 'not priced' : P.money(f.total_cost_estimated_usd)}; combined ${P.money(f.total_cost_combined_usd)})` : ''}${f.as_of_ms != null ? `, as of ${P.iso(f.as_of_ms)}` : ''}`);
  if (rc.budget) lines.push(`budget ${require('../core/run-budget.cjs').textOf(rc.budget)}`);
  if (rc.prices_warning) lines.push(`warning: ${rc.prices_warning}`);
  lines.push('');
  return lines.join('\n');
}

// ---- command -------------------------------------------------------------------------------------

async function run(ctx) {
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now(); // injectable for tests
  const parsed = parseArgs(ctx.argv);
  if (parsed.error) return usageError(parsed.error);

  const found = C.discover(ctx.cwd);
  const pricesApplied = require('./prices-config.cjs').apply(found); // the project's own rates, over the built-in table; a bad block leaves the built-in table
  const dataDir = C.dataDirOf(found, ctx);

  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: parsed.runId || 'cli', pid: process.pid } });
  try {
    return await core.readBatch(async () => { // one store copy for every read below; the core takes the batch again once if the owner is lost in the middle of it
      const { chosen, source } = await P.chooseRun(core, parsed.runId);
      if (!chosen) {
        const message = parsed.runId ? `no run row exists for ${parsed.runId}` : 'no run rows exist';
        if (!parsed.runId) {
          const empty = { run_id: null, run_id_source: source, mode: null, mode_source: 'no run', started_at_ms: null, paused_at_ms: null, ended_at_ms: null, tasks: { done: 0, total: 0 }, max_fix_rounds: null, fix_hard_cap: null, fix_hard_cap_source: null, agents: [], footer: footerOf([]) };
          return { code: 0, text: renderText(empty), json: empty };
        }
        return { code: 1, text: `belay agents: ${P.clean(message)}\n`, json: { error: { code: 'E_NOT_FOUND', message, run_id: parsed.runId } } };
      }
      const { workers: everyWorker } = await core.worker.list({ states: WORKER_STATES }); // `forgotten` rows keep their cost_usd: the money was spent
      const { tasks: everyTask } = await core.task.list({});
      const { requests: pendingReqs } = await core.permission.list({ run_id: chosen.id, states: ['pending'] });
      const pending = new Set(pendingReqs.map((r) => r.worker_id));
      const tasksById = new Map(everyTask.filter((t) => t.run_id === chosen.id).map((t) => [t.id, t]));
      const leaseTaskOf = leaseTasksOf([...tasksById.values()]);
      const { dir: orchDir, stream_path: orchStream } = P.orchestratorStreamPath(chosen.id, parsed.dir, ctx.cwd);
      const runWorkers = everyWorker.filter((w) => w.run_id === chosen.id);
      const inFlight = require('./agents-cost.cjs').inFlightFor(chosen, runWorkers, dataDir); // published figures, else read from the live streams
      const workers = runWorkers.map((w) => workerRow(w, tasksById, dataDir, { now, pending, leaseTaskOf, inFlight, doingBytes: require('./belay-facts.cjs').bytesFor(runWorkers) }));
      const orchestrator = orchestratorRow(chosen, orchStream, now);
      fillFromTranscript(orchestrator, orchDir, chosen, { now });
      borrowWindow(orchestrator, workers);
      const agents = [orchestrator, ...workers];
      const runTasks = [...tasksById.values()];
      const ownCost = orchestrator.cost_usd; // this session's alone: the budget block below shows it for an interactive run
      require('./agents-cost.cjs').addEarlier(orchestrator, chosen.orch_earlier);
      const spend = chosen.budget_usd != null ? await core.usage.spend({ run_id: chosen.id }) : null; // no query for a run without a limit
      const receipt = {
        run_id: chosen.id, run_id_source: source, ...D.modeOf(orchDir, chosen, orchestrator.stream_exists ? D.streamStart(orchStream) : null),
        started_at_ms: nn(chosen.started_at), paused_at_ms: nn(chosen.paused_at), paused_by: nn(chosen.paused_by), ended_at_ms: nn(chosen.ended_at),
        tasks: taskCount(runTasks, new Map(everyTask.map((t) => [t.id, t]))), // every run's: a review can judge work of an earlier one
        max_fix_rounds: nn(chosen.max_fix_rounds), max_conflict_rounds: nn(chosen.max_conflict_rounds), // the run row records the limit, not the rounds used
        fix_hard_cap: nn(HC.declared(chosen)), fix_hard_cap_source: HC.declared(chosen) == null ? null : nn(chosen.fix_hard_cap_source), fix_default_cap: nn(HC.defaulted(chosen)), // only a declared cap is a cap; the default nobody set is a notice (hard-cap.cjs)
        memory_notice: require('../core/memory-notice.cjs').noticeForRun(chosen, null), // this run's own notice (or null): the panel shows it, never the config's
        retrieval_models: require('../core/retrieval-view.cjs').models(require('../core/retrieval-view.cjs').describe(chosen, core.ownerInfo())), // the pinned embedder and reranker with their state, from the run row
        agents, footer: footerOf(agents), owner: core.ownerInfo(), belay: require('./belay-facts.cjs').jsonOf(await require('./belay-facts.cjs').factsOf(core, chosen, dataDir, now), chosen), // what belay itself is doing (the band's and the panel's belay line)
        ...(pricesApplied.error ? { prices_warning: `${pricesApplied.error}; the built-in price table is in use` } : {}),
        ...(chosen.budget_usd != null ? { budget: require('../core/run-budget.cjs').blockOf(chosen, spend, orchestrator.cost_basis === 'transcript, API rates' || orchestrator.cost_unpriced ? { orchestrator: { counted: false, estimate: true, usd: ownCost || 0, partial: !!orchestrator.cost_unpriced, priced: ownCost != null, unpriced_text: orchestrator.cost_unpriced_text || null, why: 'an estimate priced from its session transcript at API rates; it never counts toward the limit' } } : null) } : {}), // reported spend beside its limit; no query for a run without one
      };
      return { code: 0, text: renderText(receipt), json: receipt };
    });
  } catch (e) {
    return { code: 1, text: `belay agents: ${P.clean(e.message, 200)}\n`, json: { error: { code: e.code || 'E_INTERNAL', message: e.message } } };
  } finally {
    await core.close();
  }
}

module.exports = { run, fillFromTranscript, leaseTasksOf, taskCount, renderText, scanTail, contextOf, orchestratorRow, workerRow, footerOf, TAIL_MAX_BYTES };
