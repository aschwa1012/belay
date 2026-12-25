'use strict';
// run-cost.cjs — what a run cost, for the closing lines of `belay run` and the receipt's `cost` block. A wrong dollar figure is worse than none, so
// every part is one of three things and the line says which: REPORTED (Claude Code's own result lines), an ESTIMATE (belay priced messages no result
// line reported, or an interactive session's transcript), or UNKNOWN (never counted as $0). The word "total" is used only when every part is reported.
//
//   - a Codex worker reports no dollars (whatever its cost_usd holds): unknown, as the budget guard counts it;
//   - an orchestrator or worker with no priced model, a truncated scan, a partial estimate: unknown or "at least", never $0;
//   - a run that was carried on had an orchestrator in each life: the earlier ones' cost is added from the run's rows (core/run-lives.cjs) and named apart. When
//     they cannot be read the part is "this session only", so the figure is "at least";
//   - an orchestrator that was stopped or killed mid-turn did not report its last turn: its figure is "at least";
//   - forgotten workers keep their cost_usd: the money was spent, so they are read too.

const { WORKER_STATES } = require('../core/schema.cjs');
const RL = require('../core/run-lives.cjs');

const money = (n) => `$${Number(n).toFixed(2)}`;
const LIVE = new Set(['starting', 'running', 'idle', 'paused', 'stopping']);

// The orchestrator's part. `usage` is the headless run's usage block; `estimate` an interactive run's transcript read ({ usd, priced, partial }) or null.
// `cutShort`: it was stopped or killed, or exited non-zero, so its last turn may be unreported. `earlier`: what the orchestrators of the
// run's earlier lives cost (run-lives.cjs earlierFrom), or null. `reattached`: the attach found the run started before; with no
// earlier life to show for it, they could not be read or told apart, and the figure says that it is this session's only.
function orchestratorPart({ usage, estimate, cutShort = false, earlier = null, reattached = false }) {
  const thisSessionOnly = reattached && !earlier;
  let part;
  if (usage && usage.orch_cost_usd != null && Number(usage.orch_turns) > 0) part = { usd: Number(usage.orch_cost_usd), basis: 'reported', at_least: false };
  else if (estimate && estimate.priced !== false && estimate.usd != null) {
    // An interactive orchestrator's figure is a lower bound by construction: it prices the session file belay launched, which has no compaction
    // summaries or title calls, and a /clear continues in a new session file that belay does not follow. It is never "about".
    part = { usd: Number(estimate.usd), basis: 'estimate', at_least: true, why: `${estimate.partial ? 'some messages ran on a model with no price; ' : ''}the launched session file only: later /clear sessions, compaction summaries and title calls are not in it` };
  }
  else part = { usd: null, basis: 'unknown', at_least: true };
  if (part.usd != null && part.basis === 'reported' && cutShort) { part.at_least = true; part.why = 'it was stopped or ended abnormally, so its last turn may be unreported'; }
  if (part.usd != null && thisSessionOnly) { part.at_least = true; part.why = 'this session only: the run was resumed and earlier sessions are not counted'; }
  if (!earlier) return part;
  const before = RL.totalOf(earlier);
  return {
    ...part, session_usd: part.usd, earlier, usd: part.usd == null ? before : part.usd + (before || 0), at_least: part.at_least || earlier.at_least,
    basis: part.basis === 'estimate' || earlier.estimated_usd != null ? 'estimate' : part.usd == null && before != null ? 'reported' : part.basis,
    why: [`${part.usd == null ? 'this session, cost not known' : `this session ${money(part.usd)}${part.basis === 'estimate' ? ' estimated from its transcript' : ''}`}, ${RL.earlierText(earlier)}`, part.why].filter(Boolean).join('; '),
  };
}

// The workers' part, over every row of the run (forgotten ones included).
function workersPart(rows) {
  const p = { count: rows.length, reported_usd: 0, estimated_usd: 0, codex_unknown: 0, unknown_substrate: 0, live: 0, not_recorded: 0, partial_estimates: 0 };
  for (const w of rows) {
    if (LIVE.has(w.state)) p.live += 1; // a row not yet stopped or dead (a survivor whose kill failed): what it has cost so far is not its cost
    if (w.substrate === 'codex') { p.codex_unknown += 1; continue; } // reports no dollars: its cost_usd is the 0 every row starts with
    if (w.substrate !== 'claude-code') { p.unknown_substrate += 1; continue; } // a row that names no known substrate has no figure to trust
    const f = require('../core/cost-estimate.cjs').figures(w);
    const e = f.estimate;
    if (f.reported != null) p.reported_usd += f.reported;
    if (f.estimated != null) p.estimated_usd += f.estimated;
    if (f.reported == null && f.estimated == null && !(e && e.messages === 0 && !e.truncated)) p.not_recorded += 1;
    if (e && (e.truncated || (Array.isArray(e.unpriced_models) && e.unpriced_models.length) || (e.messages > 0 && e.usd == null))) p.partial_estimates += 1;
  }
  return p;
}

// -> the receipt's `cost` block. Reads the run's worker rows; a read that fails is named, never thrown. The class says what the figure is:
// `reported` (every part reported), `estimate` (every part has a figure, some are estimates) or `at_least` (a part is unknown or partial).
async function costBlock({ core, runId, usage, estimator, cutShort = false, earlier = null, reattached = false }) {
  let estimate = null;
  const notes = [];
  if (typeof estimator === 'function') { try { estimate = await estimator(); } catch (e) { notes.push(`orchestrator estimate failed: ${(e && e.message) || e}`); } }
  const orchestrator = orchestratorPart({ usage, estimate, cutShort, earlier, reattached });
  let workers = null;
  try {
    const { workers: rows } = await core.worker.list({ states: WORKER_STATES });
    workers = workersPart((rows || []).filter((w) => w.run_id === runId));
  } catch (e) { notes.push(`workers' cost not read: ${(e && e.message) || e}`); }
  const usd = (orchestrator.usd == null ? 0 : orchestrator.usd) + (workers ? workers.reported_usd + workers.estimated_usd : 0);
  const gaps = orchestrator.usd == null || orchestrator.at_least || !workers || workers.codex_unknown > 0 || workers.unknown_substrate > 0 || workers.live > 0 || workers.not_recorded > 0 || workers.partial_estimates > 0;
  const estimated = orchestrator.basis === 'estimate' || (workers && workers.estimated_usd > 0);
  const known = orchestrator.usd != null || (workers && (workers.reported_usd > 0 || workers.estimated_usd > 0));
  return { orchestrator, workers, usd, class: gaps ? 'at_least' : estimated ? 'estimate' : 'reported', known: !!known, ...(notes.length ? { notes } : {}) };
}

function costLine(c) {
  if (!c) return null;
  if (c.skipped) return `cost: not read (${c.skipped})`;
  const o = c.orchestrator;
  const orchNote = [o.basis === 'estimate' && !o.earlier ? 'estimate from its transcript' : null, o.why].filter(Boolean).join('; ');
  const orch = o.usd == null ? 'orchestrator cost unknown' : `orchestrator ${money(o.usd)}${orchNote ? ` (${orchNote})` : ''}`;
  let w = "workers' cost unknown";
  if (c.workers) {
    const x = c.workers;
    const bits = [`${x.count} worker${x.count === 1 ? '' : 's'} ${money(x.reported_usd)} reported`];
    if (x.estimated_usd > 0) bits[0] += ` + ${money(x.estimated_usd)} estimated from their streams`;
    if (x.codex_unknown) bits.push(`${x.codex_unknown} Codex worker${x.codex_unknown === 1 ? ' reports' : 's report'} no dollars`);
    if (x.unknown_substrate) bits.push(`${x.unknown_substrate} with an unknown substrate`);
    if (x.live) bits.push(`${x.live} not ended (live or parked), its cost so far only`);
    if (x.not_recorded) bits.push(`${x.not_recorded} with no cost recorded`);
    if (x.partial_estimates) bits.push(`${x.partial_estimates} with a partial estimate: a model with no price, or a stream too long to read`);
    w = bits.join(', ');
  }
  if (!c.known) return `cost: unknown (${orch}; ${w})${c.notes ? `; ${c.notes.join('; ')}` : ''}`;
  const head = c.class === 'reported' ? `total ${money(c.usd)}` : c.class === 'estimate' ? `about ${money(c.usd)} (includes an estimate)` : `at least ${money(c.usd)} (not every figure is known)`;
  return `cost: ${head}: ${orch}, ${w}${c.notes ? `; ${c.notes.join('; ')}` : ''}`;
}

module.exports = { costBlock, costLine, orchestratorPart, workersPart };
