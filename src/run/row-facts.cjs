'use strict';
// row-facts.cjs — the light half of what a reader says about belay's own work: what runs for a task (`evaluating`, `merging`), the "belay" line,
// and the entry point `facts`, which loads the plan executor's gates (gate-facts.cjs, 14 modules) only when a task of the run carries a plan.
// A run with no plan pays for rows and one small file read only (invariant 9). Reads the store through core calls (`call(method, args)`), writes
// nothing, starts nothing, imports no embedder. Each fact names what established it (invariant 4): a row, a claim, or the owner's activity file.
// A process is not proven by its pid alone, and a reader cannot afford a process snapshot: the owner re-stamps the activity file every 2 s, and a claim
// or a merge row older than UNPROVEN_MS is shown as "not proven running" instead of running (a reused pid after a crash cannot show hours of work).

const ACT = require('../core/activity.cjs');
const { pidAlive } = require('../core/lock.cjs');

const UNPROVEN_MS = 30 * 60 * 1000; // three times the 540 s a check run may take: older, a live pid proves nothing
const arr = (v) => (Array.isArray(v) ? v : []);
const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const dur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`; };
const short = require('./display-id.cjs').displayId; // a uuid cut in a line a human reads, a readable id whole; the JSON steps carry the whole id
// Every line that rests on the owner's activity file or on a pid says when it was last seen, not that it runs (a pid alone is not proof).
const seen = (r) => `owner last seen ${dur(r.last_seen_ms)} ago`;
const shortIds = (s) => String(s).replace(/task ([0-9a-f]{8})[0-9a-f-]{28}/g, 'task $1');
const WAITS_ON_BELAY = new Set(['waiting_now', 'dep_not_merged', 'dep_merging', 'dep_checks_failed', 'dep_checks_unfinished', 'dep_merge_stopped', 'no_slot', 'merge_busy', 'branch_red', 'dep_not_landed', 'awaiting_review']); // a wait on belay's own work, not on a worker's

// The rows every derivation reads: tasks, integrations, the step log, the evaluations that ended with no result. null when the tasks cannot be read.
async function readLight({ call, runId, run, now = Date.now(), dataDir = null }) {
  const get = async (m, key, args = {}) => { try { const r = await call(m, args); return (r && r[key]) || []; } catch { return null; } };
  const tasks = await get('task.list', 'tasks');
  if (!tasks) return null;
  const integrations = (await get('integration.list', 'integrations')) || [];
  const steps = await (async () => { try { return await require('./step-log.cjs').createStepLog((a) => call('policy.list', { ...a, run_id: runId })).read(); } catch { return []; } })(); // every row, paged (policy.list alone answers the oldest 500)
  const failures = tasks.some((t) => t.run_id === runId && t.state === 'released' && t.handoff)
    ? ((await get('memory.events', 'events', { run_id: runId, kinds: ['release_failed'] })) || []).map((e) => ({ ...e, task_id: e.task_id || (Array.isArray(e.row_ids) ? e.row_ids[0] : null) })) : [];
  return { runId, run, now, tasks, integrations, steps, failures, dataDir };
}

// What the owner's activity file says runs for a task, and whether its evaluation has a result yet.
function evaluationOf(x, snap, act) {
  const h = x.handoff;
  if (x.state !== 'released' || !h || h.stood_down) return null;
  const run = ACT.forTask(act, x.id).filter((i) => i.kind === 'evaluation_check')[0] || null;
  if (x.results && Number(x.results.evaluated_at) >= Number(h.at)) { // it has a result: only one an amended acceptance made stale is said to be checked again
    const again = x.results.stale ? ACT.evaluationFor(act, x.id) : null;
    return again ? { state: 'checking_again', since_ms: again.ms, ...(run ? { running: { command: run.command, ms: run.ms, last_seen_ms: run.last_seen_ms } } : {}), text: `being checked against the new acceptance for ${dur(again.ms)}${run ? `; ${run.command} was running for ${dur(run.ms)} (${seen(run)})` : '; no command recorded as running'}` } : null;
  }
  const lost = snap.failures.some((f) => f.task_id === x.id && Number(f.written_at) >= Number(h.at));
  const since_ms = Math.max(0, snap.now - Number(h.at));
  return lost ? { state: 'ended_without_result', since_ms, text: `its evaluation ended with no result (${dur(since_ms)} after the hand-back)` }
    : { state: 'no_result_yet', since_ms, ...(run ? { running: { command: run.command, ms: run.ms, last_seen_ms: run.last_seen_ms } } : {}), text: `hand-back released ${dur(since_ms)} ago, no evaluation result yet${run ? `; ${run.command} was running for ${dur(run.ms)} (${seen(run)})` : '; no check recorded as running'}` };
}

function mergingOf(x, snap, act) {
  const i = x.integration;
  if (!i || i.state !== 'merging' || i.stale) return null;
  const run = ACT.forTask(act, x.id, [i.id]).filter((c) => c.kind === 'integration_check')[0] || null;
  const since_ms = Math.max(0, snap.now - Number(i.at));
  return { since_ms, ...(run ? { running: { command: run.command, ms: run.ms, last_seen_ms: run.last_seen_ms } } : {}), text: `merge row written ${dur(since_ms)} ago${run ? `; ${run.command} was running for ${dur(run.ms)} (${seen(run)})` : ''}` };
}

// task rows -> the same rows with `blocked_by`, `evaluating` and `merging` where they apply. A listing carries the code and the short text; `detail`
// (task_ids, belay tasks) adds the failing commands with their output tails.
function annotate(taskRows, snap, act, blocked, { detail = false } = {}) {
  return taskRows.map((t) => {
    const raw = snap.tasks.find((r) => r.id === t.id) || t;
    const b = blocked && blocked.get(t.id); const e = evaluationOf(raw, snap, act); const m = mergingOf(raw, snap, act);
    if (!b && !e && !m) return t;
    const why = b && b.code !== 'ready' ? { blocked_by: { for: b.for, code: b.code, text: detail ? b.text : shortIds(b.text), ...(detail && b.failing && b.failing.length ? { failing: b.failing } : {}) } } : b ? { ready: true } : {};
    return { ...t, ...why, ...(e ? { evaluating: e } : {}), ...(m ? { merging: m } : {}) };
  });
}

// The "belay" line: { steps: [{ kind, text, task_id?, ms }], idle, line }. Steps in flight first (a claim whose claimant pid is alive, a merge, an
// evaluation with no result), else what the plan waits on of belay's own, at most three.
function belayNow(snap, act, blocked) {
  const items = [];
  const { runId, now } = snap;
  // A plan's merge may run its commands for the sum of their own timeouts: while the owner's activity file records one of its checks as running, the row is proven by that.
  const age = (ms, live = false) => (ms > UNPROVEN_MS && !live ? `${dur(ms)} ago, not proven running: older than any check's budget` : `${dur(ms)} ago`);
  for (const s of snap.steps) {
    if (s.run_id !== runId || s.outcome !== 'started') continue;
    if (s.claimant_pid && !pidAlive(s.claimant_pid)) continue; // a dead claimant's claim is swept, not running
    const ms = Math.max(0, now - Number(s.at));
    const live = /integrate|checks|merge/.test(String(s.step)) && !!s.task_id && act.items.some((c) => c.kind === 'integration_check' && arr(c.task_ids).includes(s.task_id));
    items.push({ kind: 'step', task_id: s.task_id || null, ms, ...(ms > UNPROVEN_MS && !live ? { unproven: true } : {}), text: `step ${s.step}${s.task_id ? ` for task ${short(s.task_id)}` : ''} (claimed ${age(ms, live)}${s.claimant_pid ? ', claimant pid alive' : ''})` });
  }
  for (const i of snap.integrations) {
    if (i.run_id !== runId || i.state !== 'merging' || (i.owner_pid != null && !pidAlive(Number(i.owner_pid)))) continue;
    const run = act.items.filter((c) => c.integration_id === i.id)[0];
    const ms = Math.max(0, now - Number(i.written_at || i.at || now));
    items.push({ kind: 'merge', integration_id: i.id, ms, ...(ms > UNPROVEN_MS && !run ? { unproven: true } : {}), text: `merging ${arr(i.task_ids).slice(0, 3).map(short).join(', ')}${arr(i.task_ids).length > 3 ? ' ...' : ''} into ${i.into_branch} (merge row written ${age(ms, !!run)}, owner pid alive)${run ? `, ${run.command} for ${dur(run.ms)} (${seen(run)})` : ''}` });
  }
  for (const x of snap.tasks) {
    if (x.run_id !== runId || isReview(x)) continue;
    const e = evaluationOf(x, snap, act);
    if (e && e.state === 'checking_again') items.push({ kind: 'evaluation', task_id: x.id, ms: e.since_ms, text: `task ${short(x.id)} is ${e.text}` });
    else if (e && e.state === 'no_result_yet') items.push({ kind: 'evaluation', task_id: x.id, ms: e.since_ms, text: `evaluating task ${short(x.id)}${e.running ? ` (${e.running.command} for ${dur(e.running.ms)}, owner last seen ${dur(e.running.last_seen_ms)} ago)` : ` (${dur(e.since_ms)} since its hand-back)`}` });
  }
  if (!items.length && blocked) {
    for (const [id, b] of [...blocked].filter(([, w]) => WAITS_ON_BELAY.has(w.code)).slice(0, 3)) items.push({ kind: 'waiting', task_id: id, text: `task ${short(id)} waits: ${shortIds(b.text)}` });
  }
  return { steps: items, idle: items.length === 0, line: items.length ? items.map((i) => i.text).join('; ') : null };
}

// One call for a reader: the rows, the activity file and the derivations. The plan executor's gates (blocked_by) are loaded only when a task of the
// run carries a plan. -> null when the run's rows cannot be read.
async function facts({ call, runId, run, dataDir, runAlive = null, now = Date.now() }) {
  const light = await readLight({ call, runId, run, now, dataDir });
  if (!light) return null;
  const act = dataDir ? ACT.read(dataDir, now) : { items: [], owner_alive: null, stale: false };
  if (!light.tasks.some((t) => t.run_id === runId && t.policy)) return { snap: light, act, blocked: new Map(), belay: belayNow(light, act, null), planned: false };
  const G = require('./gate-facts.cjs');
  const snap = await G.extend(light, call);
  const blocked = G.blockedBy(snap, { runAlive, act });
  return { snap, act, blocked, belay: belayNow(snap, act, blocked), planned: true };
}

module.exports = { readLight, evaluationOf, mergingOf, annotate, belayNow, facts, dur, short, UNPROVEN_MS };
