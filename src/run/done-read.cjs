'use strict';
// done-read.cjs — the closing report, composed when the orchestrator asks for it: `status { done_full: true }` on its adapter, while the run's done record is current
// (the run is done as of now). Nothing is stored: the report is a pure function (done-report.cjs) of the rows read here, so it is never older than the call. Three core
// reads, no more: task.list, integration.list and the run's policy steps (paged, step-log.cjs). The workers' cost and the orchestrator's live figure are taken from the
// status answer the caller already holds. A read: no row, step, key, wake or decision is written, and nothing here imports the embedding library.
//
// Why there is no report, when there is none, is one short field on the answer (`no_closing_report`): the run was never told it is done, or it moved on after its record
// (more tasks or merges since: a report would describe a run that is no longer the one on the store), or its record cannot be read.
//
// The answer's bound: the report is at most REPORT_MAX (7,000) bytes, the record beside it is the plain call's `last_done` (each list cut to 20, at most 8,000 bytes), and
// verdict and run id add under 200: ANSWER_MAX bytes in all, at any number of works.

const DONE = require('./done-wake.cjs');
const DS = require('./done-summary.cjs');
const DR = require('./done-report.cjs');
const PW = require('./policy-wakes.cjs');

const ANSWER_MAX = DR.REPORT_MAX + 8000 + 200;
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const HELD_MAX = 300;

// -> the report, from rows: pure. `answer`: the core's status answer (`run`, `workers`, `last_done`).
function derive({ all, integrations, steps }, answer) {
  const runId = answer.run && answer.run.id;
  const byId = new Map(all.map((t) => [t.id, t]));
  const tasks = all.filter((t) => t.run_id === runId && t.state !== 'cancelled');
  const work = tasks.filter((t) => !isReview(t) && !t.repairs && !t.follows_up && PW.policyOf(t, byId));
  const integrates = work.some((t) => (PW.policyOf(t, byId) || {}).integrate);
  const own = `belay/integrate/${runId}`;
  const newest = integrations.filter((i) => i.run_id === runId && i.into_branch === own).reduce((a, b) => (!a || Number(b.began_seq ?? b.seq) > Number(a.began_seq ?? a.seq) ? b : a), null);
  const shouldFix = DONE.shouldFixOf(all, tasks, byId, true);
  const mine = Array.isArray(answer.workers) ? answer.workers.filter((w) => w.run_id === runId) : null;
  const WC = require('../core/worker-cost.cjs');
  const cost = mine ? DS.pricedCost(mine) : answer.last_done.workers_cost_usd; // a Codex worker's cost is not reported: it is not in the sum, and is counted beside it
  const summary = DS.summaryOf({ runId, all, byId, tasks, shouldFix, integrates, extra: { cost_usd: cost, ...(mine ? { unpriced: WC.unpriced(mine) } : { unpriced: answer.last_done.workers_not_priced || null }) } });
  return DR.reportOf({ summary, runId, all, byId, tasks, shouldFix, newest: integrates ? newest : null, own, steps, run: answer.run, integrations });
}

// Whether the rows just read are the rows the done record was built from: the same number of distinct task ids and integration ids for the run (done-log.cjs counts them
// the same way). The reads are three calls, not a snapshot: a row written between them would give a report that disagrees with the record beside it, so then there is none.
function agrees({ all, integrations }, answer) {
  const b = answer.last_done && answer.last_done.basis, runId = answer.run && answer.run.id;
  if (!b || !Number.isFinite(b.tasks)) return false;
  const n = (rs) => new Set(rs.filter((r) => r.run_id === runId).map((r) => r.id)).size;
  return n(all) === b.tasks && n(integrations) === (b.integrations || 0);
}

// -> the report, or null when the rows read are not the record's, or throws when a read fails. `call(method, args)`: a core call as the caller's role.
async function compose(call, answer) {
  const runId = answer.run && answer.run.id;
  const rows = async (m, key, args = {}) => ((await call(m, args)) || {})[key] || [];
  const all = await rows('task.list', 'tasks');
  const integrations = await rows('integration.list', 'integrations');
  const steps = await require('./step-log.cjs').createStepLog((a) => call('policy.list', { ...a, run_id: runId })).read();
  if (!agrees({ all, integrations }, answer)) return null;
  return derive({ all, integrations, steps }, answer);
}

// -> the answer for `status { done_full: true }`. `deep` asked too: the line's answer (the deep rungs would be dropped otherwise).
async function closingAnswer(answer, call, args = {}) {
  if (!answer || typeof answer !== 'object' || args.deep === true) return answer;
  const ld = answer.last_done;
  const no = (why) => ({ ...answer, no_closing_report: why });
  if (!ld || typeof ld !== 'object') return no('this run has not been told it is done');
  if (ld.current !== true) return no(ld.current === false ? 'the run moved on after its done record (more tasks or merges since): a report now would describe a run that has changed' : 'its done record cannot be read as the present one');
  if (typeof call !== 'function') return answer;
  let report;
  try { report = await compose(call, answer); } catch (e) { return no(`the rows could not be read: ${String((e && e.message) || e).slice(0, 100)}`); }
  if (!report) return no('the run moved on while the report was read (a task or merge landed): a report now would disagree with its record; read status again');
  const h = answer.notes_held;
  const held = h && typeof h === 'object' && h.total > 0 ? require('../cli/panel-common.cjs').heldText(h) : null;
  const closing = { ...report, ...(held ? { held_notes: Buffer.from(held).subarray(0, HELD_MAX).toString('utf8').replace(/�$/, '') } : {}) };
  return { verdict: answer.verdict, run_id: answer.run ? answer.run.id : null, closing_report: closing, last_done: require('../core/done-log.cjs').compact(ld) };
}

module.exports = { closingAnswer, compose, derive, agrees, ANSWER_MAX };
