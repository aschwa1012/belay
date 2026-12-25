'use strict';
// cmd-receipts.cjs — build step S4c.
// CLI slice, mode R. The contract is in src/cli/belay.cjs: run(ctx) -> { code, text, json }, never
// printing, never calling process.exit. Reads run.list, worker.list and task.list only: no embedder, no
// git, no process and no file. A column that is absent or null is null in JSON and "not recorded" in text,
// never 0. Every string a row supplies passes through clean() before it reaches the text output.

const C = require('./config.cjs');
const WC = require('../core/worker-cost.cjs');
const { openCore } = require('../core/index.cjs');
const { WORKER_STATES } = require('../core/schema.cjs');
const RCK = require('./run-checks.cjs'); // ADR 0069: the integrate calls' own checks

const USAGE = 'usage: belay receipts [run-id] [--data <dir>] [--json]\n';
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'];
const SUM_FIELDS = [...TOKEN_FIELDS, 'cost_usd', 'tool_calls'];
const WIDTH = 120;

function usageError(message) {
  return { code: 2, text: `belay receipts: ${message}\n\n${USAGE}`, json: { error: message } };
}

function parseArgs(argv) {
  const rest = [];
  for (const a of argv) {
    if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    rest.push(a);
  }
  if (rest.length > 1) return { error: `belay receipts takes zero or one argument, a run id; got ${rest.length}` };
  if (rest.length === 1 && rest[0] === '') return { error: 'the run id is an empty string' };
  return { runId: rest[0] };
}

const nn = (x) => (x === undefined ? null : x);

function wall(startedAt, endedAt) {
  const live = endedAt == null;
  if (live || startedAt == null) return { wall_ms: null, live };
  return { wall_ms: Number(endedAt) - Number(startedAt), live: false };
}

function checkView(c) {
  return { kind: c.kind, executable: nn(c.executable), passed: nn(c.passed), ms: nn(c.ms) };
}

function taskView(t, since = null, byId = null) {
  const checks = t.results && Array.isArray(t.results.checks) ? t.results.checks : [];
  const env = t.results && t.results.env && t.results.env.env_fp ? { env_fp: t.results.env.env_fp, facts: t.results.env.facts || null, changed: t.results.env.changed || null } : null; // ADR 0080
  return { id: t.id, state: t.state, checks: checks.map(checkView), ...(env ? { env } : {}), check_history: require('../core/check-history.cjs').forReceipt(t, since, t.repairs && byId ? byId.get(t.repairs) : null) }; // ADR 0069: the commands and their changes
}

function handoffView(h) {
  if (!h) return null;
  const r = h.result && typeof h.result === 'object' ? h.result : null;
  return {
    by: nn(h.by), lease_id: nn(h.lease_id), at: nn(h.at),
    verdict: r && r.verdict !== undefined ? r.verdict : null,
    summary: r && r.summary !== undefined ? r.summary : null,
    result: nn(h.result),
  };
}

function orchestratorView(r) {
  return {
    model: nn(r.orch_model), turns: nn(r.orch_turns), model_fallback: r.orch_model_fallback || null,
    input_tokens: nn(r.orch_input_tokens), output_tokens: nn(r.orch_output_tokens),
    cache_read_tokens: nn(r.orch_cache_read_tokens), cache_creation_tokens: nn(r.orch_cache_creation_tokens),
    cost_usd: nn(r.orch_cost_usd), tool_calls: null,
    ...wall(r.started_at, r.ended_at),
  };
}

// cost_usd is what Claude Code reported. The estimate (messages no result line reported) is beside it, never inside it.
function costParts(w) {
  const e = w.cost_estimate && typeof w.cost_estimate === 'object' ? w.cost_estimate : null;
  const est = e && typeof e.usd === 'number' ? e.usd : null;
  return {
    cost_estimate: nn(w.cost_estimate), cost_source: nn(w.cost_source), cost_estimated_usd: est,
    cost_combined_usd: WC.reported(w) == null && est == null ? null : Number(WC.reported(w) || 0) + (est || 0),
  };
}

function workerView(w, tasksById, dataDir, since = null, inFlight = null) { // a task's check history is shown whole: a line is never clipped, only wrapped
  const t = w.task_id ? tasksById.get(w.task_id) : null;
  const task = t ? { ...taskView(t, since, tasksById), handoff: handoffView(t.handoff) } : null;
  return {
    id: w.id, substrate: nn(w.substrate), state: nn(w.state), model: nn(w.model), turns: nn(w.turns),
    input_tokens: nn(w.input_tokens), output_tokens: nn(w.output_tokens),
    cache_read_tokens: nn(w.cache_read_tokens), cache_creation_tokens: nn(w.cache_creation_tokens),
    cost_usd: nn(WC.reported(w)), ...(WC.note(w) ? { cost_note: WC.note(w) } : {}), ...costParts(w), ...require('../core/inflight-cost.cjs').workerFigures(inFlight, w), tool_calls: nn(w.tool_calls),
    ...wall(w.started_at, w.exited_at),
    exit_code: nn(w.exit_code), base_sha: nn(w.base_sha), head_sha: nn(w.head_sha), task,
    ...(w.model_fallback ? { model_fallback: w.model_fallback } : {}),
    ...(w.surface && typeof w.surface === 'object' ? { surface: w.surface } : {}), // what the session had (surface-record.cjs); no key for a row with none
  };
}

// Sums skip null terms; a field no agent recorded totals null, never 0. `not_recorded` counts, per
// field, the agents that carried null for it. The orchestrator has no tool-call column at all, so it is
// left out of both the sum and the count for tool_calls (Amendment 1, SF4).
function totalsOf(orchestrator, workers) {
  const agents = orchestrator ? [orchestrator, ...workers] : workers;
  const totals = { agents: agents.length, not_recorded: {} };
  for (const f of SUM_FIELDS) {
    const pool = f === 'tool_calls' ? workers : agents;
    let sum = null;
    let missing = 0;
    for (const a of pool) {
      if (a[f] == null) { missing += 1; continue; }
      sum = (sum === null ? 0 : sum) + Number(a[f]);
    }
    totals[f] = sum;
    totals.not_recorded[f] = missing;
  }
  // cost_usd above is the reported total. Dollars estimated from streams (messages no result line reported) are beside it, never inside it.
  // `cost_at_least`: a session of a carried-on run is not known, was cut short, or has only an estimate, which this total leaves out.
  const e = orchestrator && orchestrator.cost_earlier;
  if (e && (e.at_least || orchestrator.cost_session_usd == null)) totals.cost_at_least = true;
  const est = workers.filter(w => w.cost_estimate && typeof w.cost_estimate.usd === 'number');
  totals.cost_estimated_usd = est.length ? est.reduce((a, w) => a + w.cost_estimate.usd, 0) : null;
  totals.cost_estimated_workers = est.length;
  totals.cost_combined_usd = totals.cost_usd == null && totals.cost_estimated_usd == null ? null : (totals.cost_usd || 0) + (totals.cost_estimated_usd || 0);
  return totals;
}

// The run's retrieval, from the run row alone (retrieval-view.cjs): what was pinned per role, the device, any fallback and every failure the row
// records. A run that pinned nothing is on nano with no reranker, and says so.
function retrievalOf(row) {
  const RV = require('../core/retrieval-view.cjs');
  const v = RV.describe(row);
  if (!v) return { pinned: false, profile: 'cpu-fast', run: { embedder: null, reranker: null, device: 'cpu' }, tiers: {}, probe: null, fallback_from: null, behind: null, fallback: null, failures: [] };
  return {
    pinned: true, pinned_at: nn(v.pinned_at), profile: v.profile, run: v.run, tiers: v.tiers, fallback_from: v.run.fallback_from || null,
    probe: v.probe ? { ok: !!v.probe.ok, device: nn(v.probe.device), reason: nn(v.probe.reason), message: nn(v.probe.message) } : null,
    behind: v.behind && v.behind.choice ? v.behind : null, fallback: v.fallback, failures: RV.failures(v),
  };
}

function retrievalLines(r) {
  if (!r.pinned) return ['retrieval  nothing pinned: no retrieval routing is recorded on this run (the default tier is cpu-fast: nano, no reranker; the embedder mode and any refusal at start are above)'];
  const t = (x) => `${v(x.profile)} (embedder ${v(x.embedder, 60)}, reranker ${x.reranker ? v(x.reranker, 60) : 'none'}, ${v(x.device)})${x.fallback_from ? ` fell back from ${v(x.fallback_from)}` : ''}`;
  const out = [`retrieval  run tier ${t(r.run)}`];
  const same = (a, b) => a.profile === b.profile && a.embedder === b.embedder && a.reranker === b.reranker && a.device === b.device;
  for (const [role, x] of Object.entries(r.tiers)) if (!same(x, r.run)) out.push(`  ${v(role, 20)}: ${t(x)}`);
  if (r.probe) out.push(r.probe.ok ? `  gpu probe ok on ${v(r.probe.device)}` : `  gpu probe refused (${v(r.probe.reason)}): ${v(r.probe.message, 300)}`);
  if (r.behind) out.push(`  heavy backlog at start: ${r.behind.embedders.map((b) => `${v(b.embedder, 60)} ${b.rows} behind`).join('; ')}; on_heavy_behind ${v(r.behind.choice)}`);
  for (const f of r.failures) out.push(`  failure ${v(f.code, 40)}:`, ...wrap('    ', `${v(f.message, 700)}${f.options.length ? ` Next: ${f.options.map((o) => v(o, 200)).join('; ')}` : ''}`));
  return out;
}

// ---- text ----------------------------------------------------------------------------------------

// The one sanitiser: control characters (U+0000-U+001F, U+007F, U+2028, U+2029) become spaces, and the
// string is capped. Nothing a row holds can start a line of its own in the text output.
// C0, DEL, C1 (U+0080-U+009F: U+009B is an 8-bit CSI, U+0085 a NEL), the line and paragraph separators
// and the bidi controls that reorder how a line displays.
// Also the Arabic letter mark and the zero-width characters (review 3, SF12).
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028\\u2029\\u2060\\u202a-\\u202e\\u2066-\\u2069\\ufeff]', 'g');
// The cap counts code points, so a cut never splits a surrogate pair. Whitespace runs collapse to one
// space, because two spaces separate fields in the text: a value cannot print a field of its own (SF11).
function clean(x, cap = 80) {
  const s = String(x).replace(CONTROL, ' ').replace(/\s{2,}/g, ' ');
  if (s.length <= cap) return s;
  const cps = Array.from(s);
  return cps.length > cap ? cps.slice(0, cap).join('') : s;
}
const v = (x, cap) => (x === null || x === undefined ? 'not recorded' : clean(x, cap));
const iso = (ms) => (ms == null ? 'not recorded' : new Date(Number(ms)).toISOString());
const wallText = (a) => (a.live ? 'live' : (a.wall_ms === null ? 'not recorded' : `${a.wall_ms}ms`));

// A worker with messages no result line reported shows reported, estimated and the sum, each labelled.
function costNote(w) {
  const live = w.cost_in_flight_usd == null ? '' : ` + ${money(w.cost_in_flight_usd)} ${w.cost_in_flight_source}${w.cost_in_flight_partial ? ` (partial: ${w.cost_in_flight_partial_why || 'stream not yet read to its end'})` : ''}`; // a turn that has not ended: not in the reported figure
  if (w.cost_note) return ` (${w.cost_note})${live}`; // a Codex worker: tokens, no dollars
  if (!w.cost_source) return live;
  const e = w.cost_estimate;
  const n = e && typeof e.messages === 'number' ? e.messages : 0;
  if (e && e.truncated && !n) return ' (not estimated: stream tail over 16 MB)';
  const est = w.cost_estimated_usd == null ? 'not priced' : money(w.cost_estimated_usd);
  return ` + ${est} estimated from the stream (${n} message${n === 1 ? '' : 's'} no result line reported${e && e.truncated ? ', truncated' : ''}) = ${money(w.cost_combined_usd)}${live}`;
}

// At most 4 decimals, trailing zeros trimmed; a value that rounds to zero prints 0.0000.
function money(x) {
  if (x === null || x === undefined) return 'not recorded';
  const n = Number(x);
  if (!Number.isFinite(n)) return clean(x);
  let t = n.toFixed(4);
  if (Number(t) !== 0) t = t.replace(/0+$/, '').replace(/\.$/, '');
  return `$${t}`;
}

function tokensLine(a) {
  return `  in ${v(a.input_tokens)}  out ${v(a.output_tokens)}  cache-read ${v(a.cache_read_tokens)}  cache-create ${v(a.cache_creation_tokens)}`;
}

function checksText(checks) {
  if (!checks.length) return 'none';
  return checks.map(c => `${v(c.kind)}:${c.executable === false ? 'n/e' : (c.passed ? 'pass' : 'fail')} ${v(c.ms)}ms`).join(', ');
}

// ADR 0080: the environment the task's commands last ran in. Names only for what changed since the evaluation before; never a value.
function envLine(e) {
  const f = e.facts || {};
  return clean(`  environment ${e.env_fp}  node ${v(f.node)}${f.git_version ? `  git ${f.git_version}` : ''}${f.temp_drive ? `  temp ${f.temp_drive}` : ''}${e.changed && e.changed.length ? `  changed since the last evaluation: ${e.changed.join(', ')}` : ''}`, Infinity);
}

function wrap(prefix, text, width = WIDTH) {
  const room = width - prefix.length;
  const cps = Array.from(text);
  const out = [];
  for (let i = 0; i < cps.length; i += room) out.push(prefix + cps.slice(i, i + room).join(''));
  return out.length ? out : [prefix];
}

// A line longer than WIDTH is broken, never cut: at a two-space or comma boundary where one exists,
// and continuation lines are indented four spaces. A run with no boundary is broken at the width.
function brk(line) {
  if (Array.from(line).length <= WIDTH) return [line];
  const tokens = line.split(/(?<=  |, )/);
  const out = [];
  let cur = '';
  const room = () => (out.length ? WIDTH - 4 : WIDTH);
  const flush = () => { if (cur) { out.push((out.length ? '    ' : '') + cur.replace(/\s+$/, '')); cur = ''; } };
  for (const t of tokens) {
    if (Array.from(cur + t.replace(/\s+$/, '')).length > room()) flush();
    cur += t;
    while (Array.from(cur).length > room()) {
      const cps = Array.from(cur);
      const head = cps.slice(0, room()).join('');
      out.push((out.length ? '    ' : '') + head);
      cur = cps.slice(room()).join('');
    }
  }
  flush();
  return out;
}

function handoffLines(h) {
  // A hand-back by release with no verdict is the normal builder's: say what is true (it handed back; it gave no structured result, or a result with no verdict), not that something is missing.
  const given = h.result && typeof h.result === 'object' ? Object.keys(h.result) : [];
  const what = h.verdict != null ? `"${clean(h.verdict)}"` : given.length ? `by release; result fields: ${clean(given.join(', '), 80)}` : 'by release; no structured result given';
  const head = `  handoff ${what}  by ${v(h.by)}  at ${h.at == null ? 'not recorded' : iso(h.at)}`;
  const lines = [head];
  if (h.summary != null) lines.push(...wrap('    summary ', clean(h.summary, 200)));
  return lines;
}

function renderText(rc) {
  if (!rc.run) return '(no runs)\n';
  const r = rc.run;
  const state = r.ended_at != null ? `ended ${iso(r.ended_at)}` : (r.alive ? 'alive' : 'not alive, no end recorded');
  const o = rc.orchestrator;
  const lines = [
    `run ${v(rc.run_id)} (chosen by ${rc.run_id_source})`,
    `  started ${iso(r.started_at)}  ${state}  exit_reason ${v(r.exit_reason)}`,
    `  belay ${clean(require('../core/run-harness.cjs').line(r.harness), Infinity)}`, // ADR 0082
    ...(r.paused_at != null && r.ended_at == null ? [`  PAUSED${/embedder-failure [(]/.test(r.paused_by || '') ? ' for an embedder failure' : ''} ${iso(r.paused_at)} by ${v(r.paused_by)}`] : []),
    ...retrievalLines(rc.retrieval),
    `orchestrator  model ${v(o.model)}  turns ${v(o.turns)}  wall ${wallText(o)}  cost ${o.cost_earlier ? `${money(o.cost_usd)}: ${o.cost_session_usd != null ? `this session ${money(o.cost_session_usd)}` : o.cost_estimated_usd != null ? `this session estimated ${money(o.cost_estimated_usd)} from its transcript, not in the figure` : 'this session not recorded'}, ${require('../core/run-lives.cjs').earlierText(o.cost_earlier)}` : o.cost_usd == null && o.cost_estimated_usd != null ? `not reported (interactive): estimated ${money(o.cost_estimated_usd)} from its transcript${o.cost_estimated_at_ms != null ? ` as of ${iso(o.cost_estimated_at_ms)}` : ''}${o.cost_estimated_partial ? `; ${o.cost_estimated_partial}` : ''}${o.cost_estimated_lower_bound ? `; ${o.cost_estimated_lower_bound}` : ''}` : o.cost_estimate_unavailable ? `not reported (interactive): ${o.cost_estimate_unavailable}` : money(o.cost_usd)}  (orchestrator tool calls: no column)`,
    tokensLine(o),
    ...(o.model_fallback ? [`  ${require('../core/model-switch.cjs').line('', o.model_fallback)}`] : []),
  ];
  for (const w of rc.workers) {
    lines.push(`worker ${v(w.id)}  ${w.substrate == null ? '' : clean(w.substrate)}  state ${v(w.state)}  exit ${v(w.exit_code)}`);
    lines.push(`  model ${w.model == null && w.state === 'starting' ? 'not yet known (starting)' : v(w.model)}  turns ${v(w.turns)}  wall ${wallText(w)}  cost ${w.cost_note ? 'not priced' : money(w.cost_usd)}${w.cost_source ? ' reported' : ''}${costNote(w)}  tools ${v(w.tool_calls)}`);
    lines.push(tokensLine(w));
    if (w.surface) lines.push(`  ${clean(require('../core/surface-record.cjs').line(w.surface), Infinity)}`);
    if (w.model_fallback) lines.push(`  ${require('../core/model-switch.cjs').line('', w.model_fallback)}`);
    lines.push(`  base ${v(w.base_sha)}  head ${v(w.head_sha)}`);
    if (w.task) {
      lines.push(`  task ${v(w.task.id)} (${v(w.task.state)})`);
      lines.push(`  checks ${checksText(w.task.checks)}`);
      if (w.task.env) lines.push(envLine(w.task.env));
      if (w.task.check_history) lines.push(`  ${clean(require('../core/check-history.cjs').line(w.task.check_history), Infinity)}`);
      if (w.task.handoff) lines.push(...handoffLines(w.task.handoff)); else lines.push('  handoff none');
    } else lines.push('  task none');
  }
  if (!rc.workers.length) lines.push('(no workers)');
  for (const t of rc.unassigned_tasks) {
    lines.push(`unassigned task ${v(t.id)} (${v(t.state)})  checks ${checksText(t.checks)}`);
    if (t.env) lines.push(envLine(t.env));
    if (t.check_history) lines.push(`  ${clean(require('../core/check-history.cjs').line(t.check_history), Infinity)}`);
  }
  if (rc.policy_log && rc.policy_log.total) {
    const PL = require('../core/policy-log.cjs');
    lines.push(`policy steps: ${rc.policy_log.total} in all${rc.policy_log.total > rc.policy_log.steps.length ? `, newest ${rc.policy_log.steps.length}` : ''}`);
    for (const s of rc.policy_log.steps) lines.push(`  ${PL.line(s)}`);
  }
  for (const k of rc.flaky_checks || []) lines.push(require('../core/check-flake.cjs').line(k)); // 0.4.0: store-wide, beside the check history
  if ((rc.flaky_checks_total || 0) > (rc.flaky_checks || []).length) lines.push(`flaky check: ${rc.flaky_checks_total - rc.flaky_checks.length} more flipped keys not shown (${rc.flaky_checks_total} in all)`);
  for (const i of rc.integrate_checks || []) lines.push(RCK.integrateLine(i));
  const t = rc.totals;
  const miss = SUM_FIELDS.filter(f => t.not_recorded[f] > 0).map(f => `${f} ${t.not_recorded[f]}`).join(', ');
  lines.push(`totals over ${t.agents} agents  cost ${t.cost_at_least && t.cost_usd != null ? 'at least ' : ''}${money(t.cost_usd)}${t.cost_estimated_workers ? ' reported' : ''}${t.cost_estimated_workers ? `, ${money(t.cost_estimated_usd)} estimated from the streams of ${t.cost_estimated_workers} worker${t.cost_estimated_workers === 1 ? '' : 's'} (messages no result line reported), ${money(t.cost_combined_usd)} combined` : ''}  tools ${v(t.tool_calls)}`);
  if (rc.budget) lines.push(`budget ${require('../core/run-budget.cjs').textOf(rc.budget)}`);
  lines.push(`  in ${v(t.input_tokens)}  out ${v(t.output_tokens)}  cache-read ${v(t.cache_read_tokens)}  cache-create ${v(t.cache_creation_tokens)}`);
  if (miss) lines.push(`  not recorded: ${miss}`);
  lines.push('');
  return lines.flatMap(brk).join('\n');
}

// ---- command -------------------------------------------------------------------------------------

async function run(ctx) {
  const parsed = parseArgs(ctx.argv);
  if (parsed.error) return usageError(parsed.error);

  const found = C.discover(ctx.cwd);
  const dataDir = C.dataDirOf(found, ctx);

  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: parsed.runId || 'cli', pid: process.pid } });
  try {
    const { runs } = await core.run.list({});
    let chosen = null;
    let source;
    if (parsed.runId) {
      chosen = runs.find(r => r.id === parsed.runId) || null;
      source = 'argument';
      if (!chosen) {
        const message = `no run row exists for ${parsed.runId}`;
        return { code: 1, text: `belay receipts: ${clean(message)}\n`, json: { error: { code: 'E_NOT_FOUND', message, run_id: parsed.runId } } };
      }
    } else if (runs.length) {
      chosen = runs.find(r => r.alive) || runs[0];
      source = 'run.list';
    } else source = 'none';

    const owner = core.ownerInfo();
    if (!chosen) {
      const empty = { run_id: null, run_id_source: source, run: null, orchestrator: null, workers: [], unassigned_tasks: [], totals: totalsOf(null, []), owner };
      return { code: 0, text: renderText(empty), json: empty };
    }
    // worker.list hides `forgotten` rows unless asked; the money was spent whatever was forgotten after.
    // One call naming every state (the schema's own set, so a future state is tracked): one snapshot.
    const { workers: everyWorker } = await core.worker.list({ states: WORKER_STATES });
    const { tasks: everyTask } = await core.task.list({});
    const tasks = everyTask.filter(t => t.run_id === chosen.id);
    const tasksById = new Map(tasks.map(t => [t.id, t]));
    const runWorkers = everyWorker.filter(w => w.run_id === chosen.id);
    const inFlight = require('./agents-cost.cjs').inFlightFor(chosen, runWorkers, dataDir); // published, else read from the live streams (an interactive run publishes none)
    const workers = runWorkers.map(w => workerView(w, tasksById, dataDir, chosen.started_at, inFlight));
    const assigned = new Set(workers.filter(w => w.task).map(w => w.task.id));
    const orchestrator = orchestratorView(chosen);
    const orchRec = (() => { let b = chosen.budget; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } } return b && b.orchestrator && b.orchestrator.estimate ? b.orchestrator : null; })();
    if (orchestrator.cost_usd == null && orchRec && orchRec.priced !== false) Object.assign(orchestrator, { cost_estimated_usd: orchRec.usd, cost_estimated_at_ms: Number.isFinite(orchRec.at) ? orchRec.at : null, cost_estimated_source: 'the session transcript (interactive), as the run process last recorded it' }); // the one place a receipt shows an interactive orchestrator's cost
    if (orchestrator.cost_usd == null && !orchRec && chosen.orch_cost_usd == null) { // a run with no budget has no record to quote: price the transcript as belay agents does
      const e = require('./agents-cost.cjs').orchestratorEstimate(require('./panel-common.cjs').orchestratorStreamPath(chosen.id, null, ctx.cwd).dir, chosen);
      if (e && e.unavailable) orchestrator.cost_estimate_unavailable = `${e.unavailable}; belay agents shows what it can read`;
      else if (e && e.priced) Object.assign(orchestrator, { cost_estimated_usd: e.usd, cost_estimated_at_ms: null, cost_estimated_source: 'the session transcript (interactive), priced when this receipt was read', ...(e.partial ? { cost_estimated_partial: e.unpriced_text } : {}), ...(e.tail_only ? { cost_estimated_lower_bound: 'at least: only the last 32 MB of the session transcript was read' } : {}) });
      else if (e && e.unpriced_text) orchestrator.cost_estimate_unavailable = `no model of it has a rate: ${e.unpriced_text}; belay agents shows it`;
    }
    if (chosen.orch_earlier) Object.assign(orchestrator, { cost_session_usd: orchestrator.cost_usd, cost_earlier: chosen.orch_earlier, cost_usd: orchestrator.cost_usd == null && !(chosen.orch_earlier.usd > 0) ? null : (orchestrator.cost_usd || 0) + chosen.orch_earlier.usd }); // carried on: the reported cost of every life; an estimate is shown apart, never in this figure
    const receipt = {
      run_id: chosen.id, run_id_source: source,
      run: { started_at: nn(chosen.started_at), ended_at: nn(chosen.ended_at), exit_reason: nn(chosen.exit_reason), alive: !!chosen.alive, paused_at: nn(chosen.paused_at), paused_by: nn(chosen.paused_by), harness: nn(chosen.harness) },
      retrieval: retrievalOf(chosen), orchestrator, workers,
      unassigned_tasks: tasks.filter(t => !assigned.has(t.id)).map((t) => taskView(t, chosen.started_at, tasksById)),
      integrate_checks: RCK.integrateChecksOf(await core.integration.list({ run_id: chosen.id }).then((r) => r.integrations, () => []), chosen.id), // a read that fails leaves the block empty
      ...(await core.check.flake({ limit: 10 }).then((f) => ({ flaky_checks: f.keys, flaky_checks_total: f.total }))),
      ...(await core.policy.log({ run_id: chosen.id, limit: 200 }).then((l) => (l.total ? { policy_log: l } : {}))), // 0.4.0: the step log with each turn's cost; no key for a run with none
      totals: totalsOf(orchestrator, workers), owner,
      // the run's budget as the run process recorded it, with what it could not see of the orchestrator's spend (a limit set: no query otherwise)
      ...(chosen.budget_usd != null ? { budget: require('../core/run-budget.cjs').blockOf(chosen, await core.usage.spend({ run_id: chosen.id })) } : {}),
    };
    return { code: 0, text: renderText(receipt), json: receipt };
  } catch (e) {
    const detail = { code: e.code || 'E_INTERNAL', message: e.message };
    return { code: 1, text: `belay receipts: ${clean(e.message, 200)}\n`, json: { error: detail } };
  } finally {
    await core.close();
  }
}

module.exports = { run, handoffLines };
