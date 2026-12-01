'use strict';
// policy-silent.cjs — ADR 0074 amendment 17. A plan restarts a silent worker it is driving, once, and the orchestrator is woken (E12) only when
// that did not work or the worker goes silent again. A worker is silent when its row says so (`silent_since`: silent-worker.cjs, derived from
// the stream the run manager parents). The `restart_silent` step:
//   - applies to a worker the plan itself gave a task (a build, fix or round step's builder, or the reviewer of a review the plan's review or
//     re_review step handed over), while that worker holds the task and its row is running, its pid alive and silent;
//   - restarts the same worker on its session (the run manager's restart: it resumes the session) and records the step in the digest;
//   - is taken once a task: a second silence of the worker in the same task is the orchestrator's, as is any silence of a worker the plan did not
//     give the task (the orchestrator's own assignment, a worker nobody gave a task);
//   - never touches a worker that is paused, stopped or being stopped (those rows are not `running`), and never starts while the run is paused.
// A restart belay cannot do ends `skipped` with its reason, not `exception`, so it halts nothing and the silence wake reaches the orchestrator.
// The wake side judges each silence from the rows alone (`verdict`): wait while the restart is due or in flight, ok once it is done, no when it
// did not work or the worker went silent again. `holdSilent` (release-eval.cjs enrichWakes) keeps a waiting silence back for HOLD_MAX_MS.

const PR = require('./policy-relaunch.cjs');
const SG = require('./shutdown-gate.cjs');
const { sinceOf } = require('./silent-wake.cjs');

const MAX_SILENT_RESTARTS = 1; // a restart step per task
const HOLD_MAX_MS = PR.HOLD_MAX_MS; // a silence's wake waits this long for the restart step before it is sent anyway
const REOPENED = /^E_(PAUSED|NOT_NOW)/; // a claim the executor reopens is not a taken restart, and not a failed one
const TERMINAL = new Set(['done', 'cancelled', 'released', 'open']);

const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const reopened = (s) => s.outcome === 'skipped' && REOPENED.test(s.error || '');
// A step that restarted, or tried to: done, in flight, or skipped with a `restart of <id> ...` reason. Any other skip (a budget refusal, no restart path, a worker
// no longer silent, a worker not running) tried nothing, so it is not a failed restart and does not spend the task's one.
const TRIED = /^restart of /;
const tried = (s) => !reopened(s) && (s.outcome !== 'skipped' || TRIED.test(s.error || ''));
const restartsOf = (taskId, steps, runId) => (steps || []).filter((s) => s.run_id === runId && s.step === 'restart_silent' && s.task_id === taskId).sort((a, b) => Number(a.seq) - Number(b.seq));
const triggerId = (wid, since) => `${wid}@${since}`;
// The silences of task `taskId` a restart was STARTED for: each `restart` claim restartOnce wrote (key `<worker>|restart_silent|worker:<worker>@<since>:0`, task_id the
// task) and each tried restart_silent step. A restart that was started counts whether or not its step was reopened because it was slow, so the bound is real.
const CLAIM_KEY = /^.+\|restart_silent\|worker:(.+):0$/;
function spentOf(taskId, steps, runId) {
  const keys = new Set();
  for (const s of steps || []) {
    if (s.run_id !== runId || s.task_id !== taskId) continue;
    if (s.step === 'restart' && s.trigger_table === 'worker') { const m = CLAIM_KEY.exec(s.trigger_id || ''); if (m) keys.add(m[1]); } else if (s.step === 'restart_silent' && tried(s)) keys.add(s.trigger_id);
  }
  return keys;
}
const silentRow = (w) => !!w && w.state === 'running' && w.pid_alive === true && sinceOf(w.silent_since) !== null;

// The worker the plan gave task `x` and that holds it now, or null: the plan's step names a worker (never the orchestrator's own assignment),
// and that is the lease holder.
function drivenWorker(x, plan, snap, rootId) {
  if (!plan || !(isReview(x) ? plan.review : plan.build)) return null;
  if (!x.lease || x.lease.holder_role !== 'worker' || !x.lease.holder || TERMINAL.has(x.state)) return null;
  if (PR.builderOf(x, snap.steps, snap.runId, rootId) === null) return null; // no step of the plan gave this task to anyone
  return PR.builderOf(x, snap.steps, snap.runId, rootId, snap.workers) === x.lease.holder ? x.lease.holder : null;
}

// The candidate step for due() (policy-exec.cjs). `snap.workers` absent: nothing.
function due(x, plan, rev, snap, rootId) {
  if (!Array.isArray(snap.workers)) return null;
  const wid = drivenWorker(x, plan, snap, rootId);
  const w = wid && snap.workers.find((r) => r.id === wid);
  const spent = spentOf(x.id, snap.steps, snap.runId);
  if (w && w.state === 'running' && w.pid_alive === true && sinceOf(w.silent_since) === null) {
    // A restart this task's claim started was slow and reopened the claim; the worker is up and no longer silent. The claim is taken again once, to finish it done.
    const ended = new Set(restartsOf(x.id, snap.steps, snap.runId).filter(tried).map((s) => s.trigger_id)); // silences whose step ended (done, or skipped after trying)
    const open = [...spent].find((k) => !ended.has(k) && k.startsWith(`${wid}@`));
    return open ? { step: 'restart_silent', task_id: x.id, root_id: rootId, trigger: { table: 'worker', id: open, seq: 0 }, policy_rev: rev, worker: wid, role: isReview(x) ? 'review' : 'build' } : null;
  }
  if (!silentRow(w)) return null;
  if ([...spent].filter((k) => k !== triggerId(wid, w.silent_since)).length >= MAX_SILENT_RESTARTS) return null;
  return { step: 'restart_silent', task_id: x.id, root_id: rootId, trigger: { table: 'worker', id: triggerId(wid, w.silent_since), seq: 0 }, policy_rev: rev, worker: wid, role: isReview(x) ? 'review' : 'build' };
}
// Whether the pass need read worker rows for this: a task of the run is leased to a worker and not finished.
const mayNeed = (tasks, runId) => tasks.some((x) => x.run_id === runId && x.lease && x.lease.holder_role === 'worker' && !TERMINAL.has(x.state));

const skipped = (error) => ({ outcome: 'skipped', error });
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 300)}`;

// The step. `env`: { core (the step's stamped view), restart, restartOnce, restartTried } as policy-steps-run.cjs hands them. The proof of the effect is the
// worker row after the restart: a new process on the row, running, and no longer silent. The restart is started once for a claim across reopened claims
// (restartOnce): a restart still coming up (`relaunch_in_flight`) reopens the claim, and the retake finds the row up and not silent, which is the effect.
async function run(c, env) {
  const rowOf = async () => (((await env.core.worker.list({})) || {}).workers || []).find((r) => r.id === c.worker) || null;
  const w = await rowOf();
  if (!w || w.state !== 'running') return skipped(`worker ${c.worker} is ${w ? w.state : 'gone'}, not running; belay restarts only a running worker`);
  const earlier = env.restartTried ? await env.restartTried(c) : false; // this claim already started a restart (a reopened claim after relaunch_in_flight)
  if (triggerId(c.worker, w.silent_since) !== c.trigger.id) {
    if (earlier && sinceOf(w.silent_since) === null) return { outcome: 'done', row_ref: `worker:${c.worker}` }; // the restart this claim started has come up: running, no longer silent
    return skipped(earlier ? `worker ${c.worker} is silent again in a later silence than the one this step was claimed for; a restart was started for the earlier one` : `worker ${c.worker} is no longer in the silence this step was claimed for; nothing was restarted`);
  }
  const runRow = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (runRow && runRow.paused_at != null) return { outcome: 'skipped', error: 'E_PAUSED: the run is paused; the claim is reopened and the step retaken after the resume' };
  if (!env.restart) return skipped('this run has no restart path; nothing was restarted');
  let once; try { once = env.restartOnce ? await env.restartOnce(c) : true; } catch (e) { if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down; ${c.worker} was not restarted and no restart was spent`); throw e; }
  if (once === 'recent') return { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} was restarted a moment ago and may not be up yet; the step is looked at again shortly` };
  if (!once) return skipped(`restart of ${c.worker} was started earlier for this step and its row still shows it silent`);
  let rec;
  try { rec = await env.restart(c.worker); } catch (e) {
    if (e && e.code === 'E_PAUSED') return { outcome: 'skipped', error: 'E_PAUSED: the run was paused as the worker was restarted; the claim is reopened and the step retaken after the resume' };
    if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down as ${c.worker} was restarted`);
    return skipped(`restart of ${c.worker} failed: ${errText(e)}`);
  }
  if (rec && rec.relaunch_in_flight === true) return { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} is being restarted and is not up yet; the step is looked at again once it is` };
  const after = await rowOf();
  if (!after || after.state !== 'running' || after.pid === w.pid || sinceOf(after.silent_since) !== null) {
    return skipped(`restart of ${c.worker} returned but its row shows ${after ? `state ${after.state}, pid ${after.pid === w.pid ? 'unchanged' : after.pid}${sinceOf(after.silent_since) !== null ? ', still silent' : ''}` : 'no row'}`);
  }
  return { outcome: 'done', row_ref: `worker:${c.worker}` };
}

// What the rows say of a silence: 'wait' (the restart is due or in flight), 'ok' (it is done), 'no' (it did not work, or the worker went silent again:
// the wake goes, with `restart` naming which), or null (the plan does not drive this worker: the wake goes as it is).
// `ctx`: { runId, tasks, steps, workers, polOf(task) -> plan, rootOf(task) -> task }. `ev`: the silent event (worker_id, silent_since).
function verdict(ev, ctx) {
  const { runId, tasks, steps, workers } = ctx;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const snap = { runId, steps, workers };
  for (const x of tasks) {
    if (x.run_id !== runId) continue;
    const work = isReview(x) ? byId.get((Array.isArray(x.depends_on) ? x.depends_on : [])[0]) : x; // a review is driven under the plan of the work it judges
    const plan = work && ctx.polOf(work);
    if (drivenWorker(x, plan, snap, x.repairs ? ctx.rootOf(x).id : x.id) !== ev.worker_id) continue;
    const w = (workers || []).find((r) => r.id === ev.worker_id);
    if (w && sinceOf(w.silent_since) !== sinceOf(ev.silent_since)) return { v: 'ok' }; // the row no longer shows this silence (an event came, or it was restarted): there is nothing to tell
    const all = restartsOf(x.id, steps, runId).filter((s) => !reopened(s));
    const here = all.find((s) => s.trigger_id === triggerId(ev.worker_id, ev.silent_since));
    if (here) return here.outcome === 'started' ? { v: 'wait' } : (here.outcome === 'done' || here.outcome === 'superseded') ? { v: 'ok' } : tried(here) ? { v: 'no', restart: 'failed' } : { v: 'no' }; // a skip that tried nothing says nothing about a restart
    const spent = [...spentOf(x.id, steps, runId)].filter((k) => k !== triggerId(ev.worker_id, ev.silent_since));
    if (spent.length >= MAX_SILENT_RESTARTS) return { v: 'no', restart: all.some((s) => s.outcome === 'skipped' && tried(s)) ? 'failed' : 'again' }; // a restart that was started and not reported failed is one that was done, or slow
    return { v: 'wait' }; // due, and not yet claimed
  }
  return { v: null };
}

// The wake side. Called with a poll's events and the task rows (release-eval.cjs enrichWakes). A `silent` event that waits on the restart is kept in
// seen.silentHeld; one the restart handled is dropped and claimed (`dataDir`). -> the events to carry on with. One policy.list read, only while a
// silence is held or new.
async function holdSilent({ core, runId, events, seen, tasks, polOf, rootOf, workers = [], dataDir = null, now = Date.now }) {
  const held = seen.silentHeld || (seen.silentHeld = new Map());
  const fresh = events.filter((e) => e.event === 'silent' && seen.policyArmed);
  if (!fresh.length && !held.size) return events;
  let steps = null;
  try { steps = await require('./run-digest.cjs').listSteps(core, runId); } catch { steps = null; }
  const out = events.filter((e) => !fresh.includes(e));
  if (!steps) { const all = out.concat(fresh, [...held.values()].map((h) => h.ev)); held.clear(); return all; } // unreadable: nothing is kept back
  const ctx = { runId, tasks, steps, workers, polOf, rootOf };
  const drop = (ev) => {
    (seen.silentHandled || (seen.silentHandled = [])).push({ worker_id: ev.worker_id, silent_since: ev.silent_since });
    if (dataDir) { const D = require('./run-digest.cjs'); try { D.claimException({ dataDir, runId, uid: D.wakeUid(ev) }); } catch { /* the wait may return it once more */ } }
  };
  const send = (ev, r) => (r.restart ? { ...ev, restart: r.restart } : ev);
  const gone = (ev) => { const w = (workers || []).find((r) => r.id === ev.worker_id); return !!w && sinceOf(w.silent_since) !== sinceOf(ev.silent_since); }; // the row no longer shows this silence, a worker the plan drives or not
  for (const ev of fresh) {
    if (gone(ev)) { drop(ev); continue; }
    const r = verdict(ev, ctx);
    if (r.v === 'wait') held.set(`${ev.worker_id}:${ev.silent_since}`, { ev, since: now() });
    else if (r.v === 'ok') drop(ev);
    else out.push(send(ev, r));
  }
  for (const [k, h] of [...held]) {
    const r = verdict(h.ev, ctx);
    if (r.v === 'wait' && now() - h.since < HOLD_MAX_MS) continue;
    held.delete(k);
    if (r.v === 'ok') drop(h.ev); else out.unshift(send(h.ev, r));
  }
  return out;
}

module.exports = { due, run, mayNeed, holdSilent, verdict, drivenWorker, MAX_SILENT_RESTARTS, HOLD_MAX_MS };
