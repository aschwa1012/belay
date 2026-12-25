'use strict';
// agents-cost.cjs — the cost and field pieces of `belay agents` that moved out of cmd-agents.cjs (its line budget): what a partial
// total says, the in-flight estimate a read computes when the run process published none, and a worker's role from its spawn.

const UP = require('../core/usage-price.cjs');

// A transcript read's dollar figure on the orchestrator row. `u` is transcript-usage's readUsage result. A model with no rate is
// left out of the figure and named beside it (usd null only when nothing was priced).
function applyTranscriptCost(orch, u) {
  if (u.unpriced && u.unpriced.length) { orch.cost_unpriced = u.unpriced; orch.cost_unpriced_text = UP.unpricedText(u.unpriced); }
  if (u.cost_usd != null) {
    orch.cost_usd = u.cost_usd;
    orch.cost_source = 'estimate from the session transcript belay launched; /clear starts a new one that is not followed';
    orch.cost_basis = 'transcript, API rates';
    if (u.cost_partial) orch.cost_partial = true;
    if (u.cache_write_assumed_5m) orch.cost_note = `${u.cache_write_assumed_5m} message(s) gave no 5m/1h cache-write split: all priced at the 5m rate`;
  } else {
    orch.cost_note = `no rate for ${(u.unpriced_models || []).join(', ') || 'this model'}: tokens only (from the session belay launched; /clear starts a new one that is not followed)`;
  }
}

// The estimate of the turns in flight of a run's live workers, read from their streams now. A run process that has a limit publishes the
// same figures on the run row (run-budget.cjs publishedInFlight); with none published (no limit, or an interactive run, which has no tick)
// a read computes them from the END of each live worker's stream (inflight-cost.cjs tailInFlight, a fixed total of bytes), marked at least
// when the turn began before what was read. Shown labelled as an estimate; counted against nothing.
function localInFlight(workerRows, dataDir) {
  return require('../core/inflight-cost.cjs').tailInFlight(workerRows, dataDir); // bounded: the end of each stream, 2 MB in all
}

// The in-flight figures a reader shows for a run's live workers: what the run process published, else read from the streams now (an
// interactive run, or one with no limit, publishes none). null for an ended run. Shared by agents, receipts and status.
function inFlightFor(runRow, workerRows, dataDir) {
  const published = require('../core/run-budget.cjs').publishedInFlight(runRow);
  if (published && Object.keys(published.by_worker || {}).length) return published;
  return runRow && runRow.ended_at == null ? localInFlight(workerRows, dataDir) : null;
}

// The interactive orchestrator's cost for a reader that has no budget record to quote (a run with no limit): the session transcript priced
// as `belay agents` prices it. null when the run left no launch marker (not an interactive run); { unavailable } when it did and no
// transcript can be read.
const RECEIPT_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
function orchestratorEstimate(orchDir, run) {
  const fs = require('node:fs');
  const TU = require('./transcript-usage.cjs');
  let marker = null; // a marker in the folder is this run's only when it names this run, says interactive and is not from a later epoch (markerMatches)
  try { const st = fs.statSync(`${orchDir}/run-start.json`); marker = st.isFile() && st.size <= 1024 * 1024 ? JSON.parse(fs.readFileSync(`${orchDir}/run-start.json`, 'utf8')) : null; } catch { marker = null; }
  if (!TU.markerMatches(marker, run)) return null;
  const { file, refused } = TU.sessionFileOf(orchDir, run, {});
  if (!file) return { unavailable: refused && refused.length ? `no session transcript could be read (${refused[0]})` : 'no session transcript could be found' };
  const u = TU.readUsage(file, undefined, { maxBytes: RECEIPT_TRANSCRIPT_BYTES }); // bounded: a receipt reads the end of a very large transcript
  if (u.refused || !u.exists || !u.messages) return { unavailable: u.refused ? `no session transcript could be read (${u.refused})` : 'the session transcript has no messages yet' };
  return { usd: u.cost_usd, priced: u.cost_usd != null, partial: (u.unpriced || []).length > 0, unpriced_text: (u.unpriced || []).length ? UP.unpricedText(u.unpriced) : null, tail_only: !!u.tail_only, file };
}

// The orchestrator's row of a run that was carried on: `cost_usd` becomes the sum over its lives, `cost_session_usd` keeps the present one's (null: not recorded
// yet) and `cost_earlier` the rest. `e`: run.list's orch_earlier; without it, or with no figure for any earlier life, only the words change.
function addEarlier(orch, e) {
  if (!e) return;
  const RL = require('../core/run-lives.cjs'), before = RL.totalOf(e), own = orch.cost_usd;
  orch.cost_session_usd = own; orch.cost_earlier = e;
  if (before != null) orch.cost_usd = (own || 0) + before;
  if (orch.cost_usd != null) orch.cost_source = `${own == null ? 'this session not recorded yet' : `this session $${own.toFixed(2)}, ${orch.cost_source}`}; ${RL.earlierText(e)}`;
}

// A worker's role: a review task's verdict makes it a reviewer; otherwise the agent type it was spawned with, when it had one.
function roleFor(w, task) {
  if (task && task.acceptance && task.acceptance.verdict === true) return { role: 'reviewer', role_source: `task ${task.id} acceptance.verdict` };
  if (w && typeof w.agent_type === 'string' && w.agent_type) return { role: w.agent_type, role_source: 'worker row agent_type (worker_spawn)' };
  return { role: null, role_source: null };
}

module.exports = { addEarlier, applyTranscriptCost, localInFlight, inFlightFor, orchestratorEstimate, roleFor };
