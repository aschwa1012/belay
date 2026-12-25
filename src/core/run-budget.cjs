'use strict';
// run-budget.cjs — run and task budgets (dollars reported by the substrate, off unless a limit is set). The store half: limit checks, the
// spend sums over the usage ledger, the task a turn is charged to, the status block, and the two methods the run process
// uses (run.setBudget, usage.spend). Pure of the run manager: the guard that pauses a run lives in src/run/budget-guard.cjs.
// Every figure is the cost the substrate reported for a turn, at API rates; belay bills nothing. A transcript estimate of a killed turn (cost_estimate on a worker row) is never added.
// The in-flight estimate of a turn that has not ended (inflight-cost.cjs) is shown beside it, and counted only when the run's lever budget_counts_in_flight is on.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');

// The share of a limit at which the guard pauses (the turns in flight still add theirs after it).
const SOFT_THRESHOLD = 0.9;

const isLimit = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
function checkLimit(v, what) {
  if (!isLimit(v)) throw err('E_ARGS', `${what} must be a positive number (dollars at API rates)`, { [what]: v });
  return v;
}

// Is the usage ledger on for this run row? A budget forces it on in the launch levers; a run with the lever alone has it too.
function ledgerOn(runRow) {
  if (!runRow) return false;
  if (runRow.budget_usd != null) return true;
  let lv = runRow.memory_levers;
  if (typeof lv === 'string') { try { lv = JSON.parse(lv); } catch { lv = null; } }
  return !!(lv && lv.cost_ledger === true);
}

// task.create: the optional task limit. Refused when the run's ledger is off, because the spend could not be measured.
function taskLimit(E, caller, args) {
  if (args.budget_usd === undefined || args.budget_usd === null) return null;
  checkLimit(args.budget_usd, 'budget_usd');
  const run = rows.current(E.store, 'run', caller.run_id);
  if (!ledgerOn(run)) {
    throw err('E_ARGS', 'task.create budget_usd needs the usage ledger, and this run does not write one: start the run with budget_usd (a limit high enough not to bind is fine) or with the memory lever cost_ledger on; nothing was written', { budget_usd: args.budget_usd });
  }
  return args.budget_usd;
}

const recordOf = (row) => { let r = row && row.budget; if (typeof r === 'string') { try { r = JSON.parse(r); } catch { r = null; } } return r && typeof r === 'object' ? r : null; };

// The limit the spec or config gave the run at its latest start, before the user raised it at a resume. The record holds it (`given_usd`) from the second start on. In a
// first life it is the first `old` of the raises that led to the limit in force.
function givenLimit(row) {
  const rec = recordOf(row);
  if (rec && rec.given_usd !== undefined) return rec.given_usd;
  const raises = ((recordOf(row) || {}).events || []).filter((e) => e.type === 'raise' && e.scope === 'run');
  let limit = row.budget_usd;
  for (let i = raises.length - 1; i >= 0 && raises[i].new === limit && raises[i].old != null; i -= 1) limit = raises[i].old;
  return limit;
}

// run.attach: what a run that goes on (after a crash, or carried on after its end) keeps of what the user decided at a resume. The spec (or config) states a limit
// at every start, so an unchanged one says nothing new and the raise stands; a changed one is the user's newer word and is used as given (null turns it off): what the user wrote or raised last wins.
// An attach that states none (the orchestrator's own adapter) keeps the limit of the same life.
function attachLimit(args, prev, carryPause) {
  if (args.budget_usd === undefined) return carryPause && prev ? prev.budget_usd : null;
  return prev && args.budget_usd === givenLimit(prev) ? prev.budget_usd : args.budget_usd;
}

// The budget record the next epoch starts with (what was spent, raised and overridden). A changed limit is to be enforced, so it ends an override of the old one.
function attachRecord(args, prev) {
  const rec = recordOf(prev);
  if (!rec) return null;
  if (args.budget_usd === undefined) return JSON.stringify(rec);
  const ends = args.budget_usd !== givenLimit(prev) && rec.overrides && rec.overrides.run;
  return JSON.stringify({ ...rec, given_usd: args.budget_usd, ...(ends ? { overrides: { ...rec.overrides, run: false } } : {}) });
}

// After a task row is written with a limit, tell the run process (the owner's guard), if there is one.
function noteTask(E, caller, row) {
  const h = E.owner && E.owner.opts && E.owner.opts.onTaskBudget;
  if (typeof h !== 'function') return;
  try { h({ task_id: row.id, run_id: caller.run_id, budget_usd: row.budget_usd }); } catch { /* the hook is the run's, never the caller's */ }
}

// After rows are written (and, in a batch, the transaction has committed): tell the run process of each row that carries a limit.
function noteRows(E, caller, written) {
  for (const r of [].concat(written || [])) if (r && r.budget_usd) noteTask(E, caller, r);
}

// The task a turn is charged to (one task per turn, never two): the newest lease the worker held when the turn ended
// (unreleased and granted by then); else the lease released last inside the turn's window; else none (the run alone).
function turnTask(store, workerId, runId, since, until) {
  const held = store.p(`SELECT l.task_id FROM lease l JOIN (SELECT id, MAX(seq) AS m FROM lease GROUP BY id) x ON l.seq = x.m
    WHERE l.holder = ? AND l.holder_role = 'worker' AND l.run_id IS ? AND l.released_at IS NULL AND l.granted_at <= ? AND (l.expires_at IS NULL OR l.expires_at >= ?) ORDER BY l.granted_at DESC, l.seq DESC LIMIT 1`).get(workerId, runId, until, until); // an expired lease nobody renewed was not held
  if (held) return held.task_id;
  const rel = store.p(`SELECT l.task_id FROM lease l JOIN (SELECT id, MAX(seq) AS m FROM lease GROUP BY id) x ON l.seq = x.m
    WHERE l.holder = ? AND l.holder_role = 'worker' AND l.run_id IS ? AND l.released_at IS NOT NULL AND l.released_at > ? AND l.released_at <= ? ORDER BY l.released_at DESC, l.seq DESC LIMIT 1`).get(workerId, runId, since, until);
  return rel ? rel.task_id : null;
}

// The ledger sum for a run (and a task of it): dollars, turns, turns that reported no dollars, and the seq range summed.
function spendOf(store, runId, taskId = null) {
  const sql = `SELECT COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS turns, COALESCE(SUM(cost_usd IS NULL), 0) AS unknown_turns, MIN(seq) AS first_seq, MAX(seq) AS last_seq
    FROM usage WHERE run_id = ?${taskId == null ? '' : ' AND task_id = ?'}`;
  try {
    const r = taskId == null ? store.p(sql).get(runId) : store.p(sql).get(runId, taskId);
    return { usd: r.usd, turns: r.turns, unknown_turns: r.unknown_turns, first_seq: r.first_seq, last_seq: r.last_seq };
  } catch (e) {
    if (/no such table/i.test(e.message)) return { usd: 0, turns: 0, unknown_turns: 0, first_seq: null, last_seq: null };
    throw e;
  }
}

// The detail written with a pause: per worker and per task sums, and the workers whose turns reported no dollars.
function detailOf(store, runId) {
  const by = (col) => store.p(`SELECT ${col} AS k, COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS turns, COALESCE(SUM(cost_usd IS NULL), 0) AS unknown_turns FROM usage WHERE run_id = ? GROUP BY ${col}`).all(runId);
  const out = { per_worker: {}, per_task: {}, unknown_workers: [] };
  for (const r of by('worker_id')) { out.per_worker[r.k === null ? '(none)' : r.k] = r.usd; if (r.unknown_turns) out.unknown_workers.push({ worker_id: r.k, turns: r.unknown_turns }); }
  for (const r of by('task_id')) out.per_task[r.k === null ? '(run)' : r.k] = r.usd;
  return out;
}

// usage.spend { run_id?, task_id?, detail? } — a read: the sum above for the caller's run (or the run named).
async function usageSpend(E, caller, args) {
  const runId = args.run_id || caller.run_id;
  const out = spendOf(E.store, runId, args.task_id == null ? null : args.task_id);
  return args.detail ? { ...out, ...detailOf(E.store, runId) } : out;
}

// run.setBudget { budget_usd?, budget? } — the run process's write (operator): the run's limit and/or its budget record.
async function setBudget(E, caller, args) {
  const { appendRunRow } = require('./methods-run.cjs');
  const prev = rows.current(E.store, 'run', caller.run_id);
  if (!prev) throw err('E_NOT_FOUND', `no run row exists for ${caller.run_id}`, { run_id: caller.run_id });
  if (prev.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended`, { run_id: caller.run_id, ended_at: prev.ended_at });
  const next = { ...prev };
  if (args.budget_usd !== undefined) next.budget_usd = args.budget_usd === null ? null : checkLimit(args.budget_usd, 'budget_usd');
  if (args.budget !== undefined) {
    if (args.budget !== null && (typeof args.budget !== 'object' || Array.isArray(args.budget))) throw err('E_ARGS', 'run.setBudget budget must be an object or null');
    next.budget = args.budget === null ? null : JSON.stringify(args.budget);
  }
  const row = appendRunRow(E, next, E.writtenBy(caller));
  E.noteWrite();
  return row;
}

// The run's budget block (status.get's run.budget, belay agents' budget): from the run row and a ledger sum. Only for a run whose row
// carries a limit (the caller checks), so a run without one never reaches the query.
// The in-flight figures the run process published on the run row's budget record (budget-guard.cjs), or null: an ended run has no turn in
// flight, and a run with no record has none published. A read never parses a stream; it reads this.
function publishedInFlight(runRow) {
  if (!runRow || runRow.ended_at != null) return null;
  let rec = runRow.budget;
  if (typeof rec === 'string') { try { rec = JSON.parse(rec); } catch { rec = null; } }
  if (!rec) return null;
  const o = rec.orchestrator && rec.orchestrator.counted === true && Number.isFinite(rec.orchestrator.in_flight_usd) ? rec.orchestrator.in_flight_usd : 0;
  const w = rec.in_flight_workers && typeof rec.in_flight_workers === 'object' ? rec.in_flight_workers : {};
  return { orchestrator_usd: o, workers_usd: Number.isFinite(w.usd) ? w.usd : 0, by_worker: w.by_worker || {}, partial: Array.isArray(w.partial) ? w.partial : [], unpriced: Array.isArray(w.unpriced) ? w.unpriced : [] };
}

// The orchestrator's dollars that count toward the limit, from the budget record's block: the whole figure of a headless one, and in an interactive life, whose own
// estimate never counts, what the headless orchestrators of the run's earlier lives reported (`base`).
const reportedOf = (o) => { const v = o && (o.counted === true ? o.usd : o.base); return Number.isFinite(v) ? v : 0; };

// `live` is an optional { orchestrator } a reader computed itself (belay agents prices the interactive transcript), used when the run row's
// record carries no counted figure for it.
function blockOf(runRow, s, live = null) {
  let rec = runRow.budget;
  if (typeof rec === 'string') { try { rec = JSON.parse(rec); } catch { rec = null; } }
  const overridden = !!(rec && rec.overrides && rec.overrides.run);
  const state = overridden ? 'overridden' : runRow.paused_by && /\[budget [(]/.test(runRow.paused_by) && runRow.paused_at != null ? 'paused' : 'under';
  let orchestrator = rec && rec.orchestrator ? rec.orchestrator : { counted: false, why: 'no figure for it has been published yet' };
  if (live && live.orchestrator && orchestrator.counted !== true) orchestrator = { ...live.orchestrator, ...(orchestrator.base > 0 ? { base: orchestrator.base } : {}) };
  const orchUsd = reportedOf(orchestrator); // the guard pauses on ledger + this
  const pub = publishedInFlight(runRow) || { orchestrator_usd: 0, workers_usd: 0, partial: [], unpriced: [] };
  const counted = !!(rec && rec.counts_in_flight === true); // run-spec lever budget_counts_in_flight: the guard pauses on reported + in flight
  const inFlightTotal = pub.orchestrator_usd + pub.workers_usd;
  return {
    orchestrator_note: orchestratorNote(orchestrator), limit_usd: runRow.budget_usd, spent_usd: s.usd + orchUsd + (counted ? inFlightTotal : 0), ledger_usd: s.usd, unknown_turns: s.unknown_turns, state,
    basis: counted ? 'reported + in flight (estimate)' : 'reported', orchestrator,
    in_flight: { usd: inFlightTotal, orchestrator_usd: pub.orchestrator_usd, workers_usd: pub.workers_usd, label: 'in flight (estimate)', counted, partial: pub.partial.length > 0, unpriced: pub.unpriced.length > 0 },
  };
}
// What the budget cannot see of the orchestrator, in one wording for status, agents, the panel JSON and the receipt: null when it is counted whole.
function orchestratorNote(o) {
  const m = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  if (o && o.counted !== true && o.estimate) {
    if (o.priced === false) return `the orchestrator's spend is not counted: ${o.unpriced_text || 'no model of it has a rate'}`;
    return `the orchestrator's estimated ${m(o.usd || 0)} is not counted toward the limit${o.partial && o.unpriced_text ? `; ${o.unpriced_text}` : ''}${Number.isFinite(o.at) ? ` (as of ${new Date(o.at).toISOString().slice(11, 19)}Z)` : ''}`;
  }
  if (!o || o.counted !== true) return `the orchestrator's spend is not counted${o && o.why ? ` (${o.why})` : ''}`;
  if (o.partial) return `the orchestrator's spend is not fully counted: ${o.unpriced_text || 'a model with no rate'}`;
  return null;
}
const statusBlock = (E, runRow) => blockOf(runRow, spendOf(E.store, runRow.id));

// One line, every figure the reported cost per turn: "at least $4.10 of $20.00 reported (under); 6 turns report no dollars".
function textOf(b) {
  const m = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  const orch = reportedOf(b.orchestrator) > 0 ? `, ${m(reportedOf(b.orchestrator))} of it ${b.orchestrator.counted === true ? `the orchestrator's${b.orchestrator.estimate ? ' (estimate from its transcript)' : ''}` : 'earlier orchestrator sessions\''}` : '';
  const f = b.in_flight && b.in_flight.usd > 0 ? b.in_flight : null;
  const part = f && f.partial ? ', partial: a stream is not yet read to its end' : '';
  const fl = !f ? '' : f.counted ? `; ${m(f.usd)} of it in flight (estimate${part}), counted` : `; ${m(f.usd)} in flight (estimate${part}), not counted`;
  const state = b.state === 'under' && b.spent_usd >= b.limit_usd ? 'limit reached' : b.state; // `under` is every run neither paused nor overridden; an ended one keeps no pause, whatever it spent
  return `${b.unknown_turns ? 'at least ' : ''}${m(b.spent_usd)} of ${m(b.limit_usd)} reported${orch} (${state})${fl}${b.unknown_turns ? `; ${b.unknown_turns} turn${b.unknown_turns === 1 ? '' : 's'} report no dollars` : ''}${b.orchestrator_note ? `; ${b.orchestrator_note}` : ''}`;
}

module.exports = { SOFT_THRESHOLD, isLimit, checkLimit, ledgerOn, taskLimit, attachLimit, attachRecord, reportedOf, noteTask, noteRows, turnTask, spendOf, detailOf, usageSpend, setBudget, statusBlock, blockOf, publishedInFlight, textOf };
