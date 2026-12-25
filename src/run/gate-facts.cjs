'use strict';
// gate-facts.cjs — why a planned task is not being built or merged (`blocked_by`), from the plan executor's own gates. Loaded by row-facts.cjs only
// when a task of the run carries a plan (it pulls in the executor's modules). The gates and the claim filter are build-gate.cjs's, which
// policy-exec.cjs `due` and its pass use: a step is offered by `due` when the gate answers null and is taken when its (step, trigger) has no claim; the
// readers print the same answers, so what a reader says is ready is what the pass takes, and a claimed or halted step is named as such. The facts
// the pass reads that are not rows (an adapter-local merge in flight) are not known to a reader; none exists on this branch.

const PW = require('./policy-wakes.cjs');
const RF = require('./policy-rounds.cjs');
const BG = require('./build-gate.cjs');
const { due, planOf, MAX_PARALLEL_BUILDS } = require('./policy-exec.cjs');
const MR = require('./made-review.cjs');
const RW = require('./review-wait.cjs');
const EX = require('./explain.cjs');

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const clean = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);

// The light snapshot plus what the executor's pass also reads: the plan revisions (an amend lifts a halt), the fix caps, the build cap.
async function extend(light, call) {
  const { runId, run, tasks } = light;
  let revisions, revisionsFailed;
  try {
    const r = await require('./policy-revisions-read.cjs').readRevisionsTo((a) => call('policy.revisions', a), PW.familyIds(runId, tasks), 50);
    revisions = r.revisions; revisionsFailed = r.failed;
  } catch (e) { revisions = undefined; revisionsFailed = String((e && e.message) || e).slice(0, 160); }
  return { ...light, rounds: { caps: RF.capsOf(run) }, ...(revisions ? { revisions } : {}), ...(revisionsFailed ? { revisionsFailed } : {}), maxBuilds: Number.isInteger(run && run.max_parallel_builds) && run.max_parallel_builds > 0 ? run.max_parallel_builds : MAX_PARALLEL_BUILDS };
}

const QN_STILL = (dueNow) => require('./queue-notice.cjs').stillDue(dueNow);

// -> Map(task id -> { for: 'build' | 'merge' | 'assign' | 'evaluate', code, text, ... }) for every task of the run that waits on a gate, on a pass or on the orchestrator. A task the pass takes next says `ready`.
// `act`: the owner's activity file as read (activity.cjs), when the reader has it.
function blockedBy(snap, { runAlive = null, act = null } = {}) {
  const out = new Map();
  const { runId, run } = snap;
  const all = snap.tasks; const byId = new Map(all.map((t) => [t.id, t]));
  const tasks = all.filter((t) => t.run_id === runId && t.state !== 'cancelled');
  const ints = new Map(snap.integrations.map((i) => [i.id, i]));
  const built = new Map(snap.steps.filter((s) => s.run_id === runId && s.step === 'build' && ['done', 'started', 'superseded'].includes(s.outcome)).map((s) => [s.task_id, s.outcome]));
  const rf = RF.ctxOf({ runId, now: snap.now, tasks: all, steps: snap.steps, failures: snap.failures, caps: snap.rounds.caps, integrations: snap.integrations });
  const red = RF.redOf(rf, (t) => planOf(t, byId));
  const merging = snap.integrations.find((i) => i.run_id === runId && i.state === 'merging' && i.stale !== true) || null; // a row whose owner pid is gone is no merge in flight (the pass also rules out a reused pid; a reader cannot)
  const ctx = { byId, built, ints, runId, repairsHead: BG.repairsHeadOf({ runId, byId, rf, red, RF }) };
  const dueNow = due({ ...snap, maxBuilds: snap.maxBuilds });
  const claimed = BG.claimedMap(snap.steps);
  const latest = BG.latestMap(snap.steps);
  const exs = PW.derive(snap);
  const halted = PW.haltedIds(exs, all);
  const haltsOf = (x) => EX.halts(exs, all, runId).filter((h) => PW.haltScope(h.task, all).has(x.id)); // the active halts that cover the task, and so what lifts them
  const inFlight = require('./policy-exec.cjs').buildsInFlight({ runId, tasks: all, steps: snap.steps }).size; // the executor's own count of slots in use (a build being spawned counts)
  const held = run && run.ended_at != null ? 'the run has ended' : run && run.paused_at != null ? `the run is paused${run.paused_by ? ` (${clean(run.paused_by, 40)})` : ''}; nothing is taken until it resumes` : runAlive === false ? 'the run\'s adapter is not running, so nothing takes the next step' : null;
  ctx.ended = !!run && run.ended_at != null; ctx.paused = !!run && !ctx.ended && run.paused_at != null; // what the build gate says of the run's state
  ctx.running = !run || held !== null ? false : runAlive === true; // true only when the run is known live (adapter running, not paused, not ended): the build gate says a step is at work only then
  // What the pass does with a task whose gates are open: the filters it applies after `due`, in its order (policy-exec.cjs pass).
  const pass = (x, step, forWhat) => {
    const d = dueNow.find((e) => e.task_id === x.id && step.includes(e.step));
    if (!d) return { for: forWhat, code: 'not_due', text: 'no step is due for it: nothing holds it back and nothing is about to take it; if it should move, the orchestrator assigns or amends it' };
    if (x.state === 'done' && halted.has(x.id)) return { for: forWhat, code: 'halted', text: EX.reason(haltsOf(x)) }; // a claimed step's words say assign or cancel, which the core refuses on done work: what lifts the halt comes first
    const c = BG.claimBlock(d, claimed, x);
    if (c) return { for: forWhat, ...c };
    if (halted.has(x.id)) return { for: forWhat, code: 'halted', text: EX.reason(haltsOf(x)) };
    if (held) return { for: forWhat, code: 'run_held', text: held };
    if (d.waits && d.waits.role === 'reviewer') return { for: forWhat, code: 'waiting_reviewer', worker: d.waits.worker, task: d.waits.task, text: require('./review-wait.cjs').words(d.waits) }; // queued behind its reviewer (review-wait.cjs)
    if (d.waits) return { for: forWhat, code: 'waiting_builder', ...(d.waits.worker ? { worker: d.waits.worker } : {}), task: d.waits.task, text: require('./builder-wait.cjs').words(d.waits) }; // queued behind its builder: no slot spent (builder-wait.cjs)
    if (d.capped) { // the executor gives the run's slots to the due builds in order (policy-exec.cjs due): the tasks ahead of this one take what is left of them this pass
      const ahead = dueNow.filter((e) => (e.step === 'build' || e.step === 'relaunch') && !e.capped && !e.waits).length;
      return { for: forWhat, code: 'no_slot', text: `${inFlight} build${inFlight === 1 ? '' : 's'} in flight and ${ahead} task${ahead === 1 ? '' : 's'} ahead of it take the run's ${snap.maxBuilds} build slots this pass (max_parallel_builds); it starts when one frees` };
    }
    return { for: forWhat, code: 'ready', text: forWhat === 'merge' ? 'nothing in the rows holds its merge: the plan takes it on its next pass, unless a merge of the plan\'s own adapter is in flight (a reader cannot see that)' : 'nothing holds it: the plan takes it on its next pass' };
  };
  const UN = require('../core/amended-unchecked.cjs'), ACT = require('../core/activity.cjs');
  for (const x of tasks) {
    if (UN.is(x)) { if (!ACT.evaluationFor(act, x.id)) out.set(x.id, { for: 'evaluate', code: 'not_checked', text: UN.TEXT }); continue; } // its acceptance was amended after its checks ran: no step is due, and nothing holds it while the new check runs (row-facts.cjs says that)
    if (isReview(x)) { // a review the orchestrator made: driven by its own review step, or unassigned because nothing hands it out (made-review.cjs)
      const wait = x.state === 'open' && !x.lease && x.handoff == null && (x.depends_on || []).find((d) => { const w = byId.get(d); return !w || w.state !== 'done'; });
      if (MR.isMade(x) && x.state === 'open' && !x.lease && x.handoff == null) out.set(x.id, wait ? { for: 'assign', code: 'dep_not_done', task: wait, text: `waiting for task ${wait} to be done (it is ${(byId.get(wait) || { state: 'missing' }).state})` } : pass(x, ['review', 'relaunch'], 'assign'));
      else if (MR.unassigned(x, byId)) out.set(x.id, { for: 'assign', code: 'review_unassigned', text: MR.NOTICE });
      continue;
    }
    const p = planOf(x, byId);
    if (x.state === 'open' && !x.lease) {
      const b = BG.buildBlock(x, p && p.plan, ctx);
      out.set(x.id, b ? { for: 'build', ...(b.code === 'fix_task' ? BG.fixTaskBlock(x, { byId, dueNow, claimed, steps: snap.steps, halted }) : b) } : pass(x, ['build', 'relaunch'], 'build'));
    } else if (x.state === 'done' && p && !x.repairs && x.results && x.results.evaluated_at != null && !BG.isRelease(x) && (p.plan.review || p.plan.integrate) && !x.review && !(x.integration && x.integration.state !== 'not_merged')) {
      out.set(x.id, { for: 'merge', code: 'outside_plan', text: 'evaluated outside the plan (before any hand-back, or while a worker holds it): review and merge it yourself' });
    } else if (x.state === 'done' && p && p.plan.integrate === 'on_hold' && !x.repairs) {
      const rw = !x.review ? dueNow.find((e) => e.task_id === x.id && e.step === 'review' && RW.is(e)) : null; // its review waits on a reviewer busy with another task (review-wait.cjs)
      const b = BG.mergeBlock(x, { ...ctx, rf, mf: RF.mergeFixOf(rf, x.id), merging, red, RF });
      if (rw && b && b.code === 'awaiting_review' && !halted.has(x.id)) { out.set(x.id, { for: 'merge', code: 'waiting_reviewer', worker: rw.waits.worker, task: rw.waits.task, text: `its review is ${RW.words(rw.waits)}` }); continue; }
      if (b && b.code === 'review_not_holding' && halted.has(x.id)) out.set(x.id, { for: 'merge', code: 'halted', text: EX.reason(haltsOf(x)) }); // refuted and halted: no fix is coming, so what lifts the halt is said, not "its builder fixes it first"
      else if (b && b.code !== 'merged') out.set(x.id, { for: 'merge', ...b, ...(b.code === 'review_not_holding' ? BG.refutedBlock(x, { tasks: all, byId, runId, dueNow, claimed, steps: snap.steps, halted, plan: p.plan }) : null) });
      else if (!b) out.set(x.id, pass(x, ['integrate'], 'merge'));
    }
  }
  // A step the plan tried and put back (a skip it reopens): the cause is on the step row, e.g. "E_NOT_NOW: waiting for reviewer rv-1, busy with task T, waiting since 40000", "E_NOT_NOW: b1 is starting and is not up yet".
  for (const d of dueNow) {
    const row = latest.get(BG.keyOf(d.step, d.trigger));
    if (!row || row.outcome !== 'skipped' || !/^E_NOT_NOW/.test(row.error || '')) continue;
    const cur = out.get(d.task_id);
    if (cur && cur.code !== 'ready' && !require('./step-wait.cjs').waitOf(row)) continue; // a wait on a temporary refusal is the reason that matters
    const ago = row.finished_at || row.at ? ` ${Math.max(0, Math.round((snap.now - Number(row.finished_at || row.at)) / 1000))}s ago` : '';
    const busy = require('./run-digest.cjs').waitOf(row); // a step that names a busy worker (policy-steps-run.cjs busyOutcome), read as the digest line reads it
    const queuedN = busy ? require('./queue-notice.cjs').behind(snap.steps, busy.worker, QN_STILL(dueNow)) : 0; // how many steps wait behind that worker (queue-notice.cjs)
    const what = busy ? `waiting for ${busy.role} ${busy.worker}, busy with task ${busy.busy}${busy.paused_by ? ` (paused by ${busy.paused_by})` : ''}, ${Math.max(0, Math.round((snap.now - busy.since) / 60000))} min${queuedN > 1 ? `, ${queuedN} steps wait behind it` : ''}: the claim is reopened and the step retaken once it is free` : `the plan tried ${d.step}${ago} and put it back: ${clean(row.error, 200)}; it is retaken on a later pass`;
    out.set(d.task_id, { for: d.step, code: 'waiting_now', text: what });
  }
  // A halt whose lift cannot be seen because the plan revisions could not be read says so (an amend would otherwise read as "not lifted" in silence).
  if (snap.revisionsFailed) for (const [id, v] of out) if (v.code === 'halted') out.set(id, { ...v, text: `${v.text}; the plan revisions could not be read (${snap.revisionsFailed}), so a plan amend cannot be seen as lifting it` });
  return out;
}

// The steps the executor would offer on these rows (policy-exec.cjs due), for a reader that must not load the executor itself (a CLI command).
const dueOf = (snap) => due({ ...snap });

module.exports = { extend, blockedBy, dueOf };
