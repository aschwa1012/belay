'use strict';
// policy-relaunch.cjs — a plan relaunches a builder that died unexpectedly, once, and the orchestrator is woken (E4) only when that did not work
// (ADR 0074). A worker's death releases its leases and puts the task it held back to `open` (core/lease-holder-dead.cjs), so a task the plan's
// build or fix step gave a worker, now `open` and unleased with that worker's row `dead`, is a builder that died mid-task. The `relaunch` step:
//   - restarts the same worker on its session (the run manager's restart: it resumes the session, or starts fresh with a resume document when none is
//     left, and grants the death-released lease back); if the lease is not back, it assigns the task, and a worker that cannot hold it is
//     stopped, never left running beside whoever has the task; else
//   - spawns a fresh coder with the plan's `build.spawn` agent type on the same task and tree (the spawn assigns the task, as the build step
//     does); belay retires that coder like any it spawned.
// Only an unexpected death relaunches. A stop is a `stopped` row, not a death; a human's `belay worker kill` leaves a mark (core/kill-mark.cjs)
// and is the human's. A Codex worker whose turn failed on a usage limit or on its sign-in is not relaunched either: the next turn would fail the same
// way, so the one relaunch is kept and the orchestrator is woken at once. One relaunch a task: a claim that was not reopened uses the bound. A relaunch belay cannot do ends `skipped` with its
// reason, not `exception` (a budget refusal too), so it raises no E8 and halts nothing, and the death's own E4 wake reaches the orchestrator.
// The builders it covers are every worker the plan itself gave a task: a build step's, a fix step's, and the fix tasks the round steps make
// (fix_conflict, fix_checks, fix_commit); and the reviewer of a review task the plan's review or re_review step gave a worker, by the same rules
// (a fresh reviewer is spawned from the plan's `review.spawn`).
// Never taken for a task the plan did not give a worker (no such step) or a worker still alive.
// The wake side judges each death from the rows alone (`verdict`): wait while a relaunch is due or in flight, ok once it is done, no when
// it cannot or did not work. `holdDeaths` (release-eval.cjs enrichWakes) keeps a waiting death back for HOLD_MAX_MS.
// A death a relaunch handled is claimed, so no path returns it later.

const KM = require('../core/kill-mark.cjs');
const SG = require('./shutdown-gate.cjs');
const TE = require('./turn-error.cjs');

const MAX_RELAUNCHES = 1; // a relaunch step per task; the second death of the same task wakes
const HOLD_MAX_MS = 120000; // a death's wake waits this long for the relaunch step before it is sent anyway
const REOPENED = /^E_(PAUSED|NOT_NOW)/; // a claim the executor reopens is not a taken relaunch, and not a failed one

const FIX_STEPS = new Set(['fix', 'fix_conflict', 'fix_checks', 'fix_commit']); // the steps that make a fix task and hand it to the builder
const REVIEW_STEPS = new Set(['review', 're_review']); // the steps that make a review task and hand it to a reviewer
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const reopened = (s) => s.outcome === 'skipped' && REOPENED.test(s.error || '');
const stepsOf = (steps, runId) => (steps || []).filter((s) => s.run_id === runId);
const relaunchesOf = (taskId, steps, runId) => stepsOf(steps, runId).filter((s) => s.step === 'relaunch' && s.task_id === taskId).sort((a, b) => Number(a.seq) - Number(b.seq));

// The worker the plan gave this task: its latest done build step (a fix task: the done fix step that made it; a review: the review step that made
// it). null when the plan gave it none.
function builderOf(x, steps, runId, rootId, workers = null) {
  const given = stepWorkerOf(x, steps, runId, rootId);
  if (!given || !Array.isArray(workers)) return given;
  // The step's row names the worker it was claimed for, and a round step may hand the task to another (a fresh coder when that worker was dead):
  // the worker rows say who held the task last (`task_id`: the task of a worker's newest lease), and that is the one whose death leaves it open.
  const held = workers.filter((w) => w.task_id === x.id).sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0) || (Number(b.last_event_at) || 0) - (Number(a.last_event_at) || 0));
  return held.length ? held[0].id : given;
}
function stepWorkerOf(x, steps, runId, rootId) {
  const mine = stepsOf(steps, runId).filter((s) => s.outcome === 'done' && s.worker_id);
  if (isReview(x)) { const r = mine.filter((s) => REVIEW_STEPS.has(s.step) && s.row_ref === `task:${x.id}`).pop(); return r ? r.worker_id : null; }
  if (x.repairs) {
    const built = mine.some((s) => s.step === 'build' && s.task_id === rootId);
    const f = mine.filter((s) => FIX_STEPS.has(s.step) && s.row_ref === `task:${x.id}`).pop();
    return built && f ? f.worker_id : null;
  }
  const b = mine.filter((s) => s.step === 'build' && s.task_id === x.id).pop();
  return b ? b.worker_id : null;
}
const used = (taskId, steps, runId) => relaunchesOf(taskId, steps, runId).filter((s) => !reopened(s)).length;

// -> the worker whose death left task `x` open, when the plan may relaunch it (before the worker's row is looked at), else null.
function builderToRelaunch(x, plan, steps, runId, rootId, workers = null) {
  if (!plan || !(isReview(x) ? plan.review : plan.build) || x.state !== 'open' || x.lease) return null; // `plan`: the plan of the work the task is (a review: of the work it judges)
  if (used(x.id, steps, runId) >= MAX_RELAUNCHES) return null;
  return builderOf(x, steps, runId, rootId, workers);
}

// The candidate step for due() (policy-exec.cjs): the builder's row is `dead` and no operator killed it. `snap.workers` absent: nothing.
function due(x, plan, rev, snap, rootId) {
  if (!Array.isArray(snap.workers)) return null;
  const wid = builderToRelaunch(x, plan, snap.steps, snap.runId, rootId, snap.workers);
  const w = wid && snap.workers.find((r) => r.id === wid);
  if (!w || w.state !== 'dead') return null;
  if (typeof snap.isKilled === 'function' && snap.isKilled(w)) return null;
  if (TE.restartIsVain(w)) return null;
  if (require('./policy-return.cjs').takenByEnd(w, snap.life, snap.isKilled)) return null; // it died with an earlier life of the run: the return step's
  return { step: 'relaunch', task_id: x.id, root_id: rootId, trigger: { table: 'task', id: x.id, seq: Number(x.seq) || 0 }, policy_rev: rev, worker: wid, role: isReview(x) ? 'review' : 'build', cfg: isReview(x) ? require('./review-panel.cjs').entryOf(plan, snap.steps, snap.tasks, wid) : plan.build, ...(isReview(x) ? { tree_task: (Array.isArray(x.depends_on) ? x.depends_on : [])[0] || x.id } : {}) };
}
// Whether the pass need read worker rows at all: some task is open, unleased, and was given to a worker by the plan.
const mayNeed = (tasks, steps, runId, rootOf) => tasks.some((x) => x.run_id === runId && builderToRelaunch(x, { build: true, review: true }, steps, runId, x.repairs ? rootOf(x).id : x.id));

const skipped = (error) => ({ outcome: 'skipped', error });
const paused = (why) => ({ outcome: 'skipped', error: `E_PAUSED: ${why}; the claim is reopened and the step retaken after the resume` });
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 300)}`;

// Whether `worker` handed task `t` back since `began`. A restart waits up to 30 s for the first turn, and a worker that was nearly finished hands its work in within it: that is
// a restart that worked, and the task (released, or done once it is evaluated) must not be given to it a second time.
const handedBack = (t, worker, began) => !!(t && ['released', 'done'].includes(t.state) && t.handoff && t.handoff.by === worker && Number(t.handoff.at) >= began);

// The step. `env`: { core (the step's stamped view), assign, spawn, restart, stop, dataDir } as policy-steps-run.cjs hands them.
async function run(c, env) {
  const t = await env.core.task.get({ task_id: c.task_id });
  if (!t || t.state !== 'open' || t.lease) return skipped(`${c.task_id} is no longer open and unassigned`);
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const w = ws.find((x) => x.id === c.worker);
  if (!w || w.state !== 'dead') return skipped(`builder ${c.worker} is ${w ? w.state : 'gone'}, not dead`);
  if (KM.isKilled(env.dataDir, c.worker, w.pid, w.pid_created)) return skipped(`builder ${c.worker} was killed by an operator's command; belay does not undo it`);
  if (env.dataDir) { const D = require('./run-digest.cjs'); let told = false; try { told = D.isClaimed({ dataDir: env.dataDir, runId: env.runId, uid: D.deathUid(c.worker, 'death', D.lifeOf(w.pid, w.pid_created)) }); } catch { told = false; } if (told) return skipped(`the death of ${c.worker} was already reported to the orchestrator, which decides now`); }
  const runRow = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (runRow && runRow.paused_at != null) return paused('the run is paused');
  const holder = async () => ((await env.core.task.get({ task_id: c.task_id })) || {}).lease || null;
  const why = [], began = Date.now();
  if (env.restart) {
    try {
      // The restart's own claim (policy-exec.cjs restartOnce) is the row that says this retake has begun it, which the stall reading counts as movement (stall-quiet.cjs restartOf). Its answer is not used here: a relaunch is once per task by its own claim.
      if (env.restartOnce) await env.restartOnce(c);
      await env.restart(c.worker);
      const now = await env.core.task.get({ task_id: c.task_id });
      if (handedBack(now, c.worker, began)) return { outcome: 'done', row_ref: `task:${c.task_id}` };
      let l = (now && now.lease) || null;
      if (!l) { try { await env.assign({ task_id: c.task_id, worker_id: c.worker }); } catch (e) { why.push(`restarted, but ${c.task_id} could not be given back: ${errText(e)}`); } l = await holder(); }
      if (l && l.holder === c.worker) return { outcome: 'done', row_ref: `lease:${l.id}` };
      why.push(l ? `restarted, but ${c.task_id} is held by ${l.holder}` : `restarted, but it holds no lease on ${c.task_id}`);
      if (env.stop) { try { await env.stop(c.worker); why.push(`${c.worker} was stopped`); } catch (e) { why.push(`${c.worker} is running and could not be stopped: ${errText(e)}`); } } // a worker with no task is not left running in the tree
      return skipped(`relaunch refused: ${why.join('; ')}`);
    } catch (e) {
      if (e && e.code === 'E_PAUSED') return paused('the run was paused as the builder was restarted');
      if (SG.isRefusal(e)) return SG.skipped('the adapter is shutting down as the builder was restarted');
      why.push(`restart: ${errText(e)}`);
    }
  } else why.push('this run has no restart path');
  return (await freshOne(c, env, t, why)) || skipped(`relaunch refused: ${why.join('; ')}`);
}

// Who works in `dir`, the tree of the work the step is for, beside the step's own worker. Reviewers of one work judge it side by side, so another one with its review open is no
// reason to keep a reviewer out.
async function busyIn(c, env, dir) {
  if (!dir) return [];
  const review = c.role === 'review';
  const others = await require('./policy-rounds-run.cjs').writersIn(env, dir, c.worker, c.root_id, null, null, review);
  if (!review || !others.length) return others;
  const held = (((await env.core.task.list({})) || {}).tasks || []).filter((x) => x.lease && x.lease.holder_role === 'worker');
  return others.filter((o) => { const mine = held.filter((x) => x.lease.holder === o.id); return !(mine.length && mine.every(isReview)); });
}

// A fresh worker of the plan's spawn on task `t`, in the place of one that could not be brought back (this step's, and policy-return.cjs's) -> the step's end, or null with the
// reason added to `why`. The tree is looked at just before: a restart that failed took a while, and nobody is started beside somebody who began to work there meanwhile.
async function freshOne(c, env, t, why) {
  const holder = async () => ((await env.core.task.get({ task_id: c.task_id })) || {}).lease || null;
  const spawn = c.cfg && c.cfg.spawn && !(c.role !== 'review' && c.cfg.share) ? c.cfg.spawn : null; // a shared builder is not replaced by a fresh one: it would be a second builder for the label (the wake goes to the orchestrator)
  if (spawn && env.spawn) {
    const wt = (await env.core.task.get({ task_id: c.tree_task || c.task_id })).worktree; // a reviewer is spawned naming the tree of the work it judges (a Claude Code one then starts in a home folder)
    if (!wt || !wt.path || wt.removed_at) { why.push(`and ${c.task_id} has no belay worktree to start a coder in`); return null; }
    const woke = await busyIn(c, env, wt.path);
    if (woke.length) { why.push(`${woke.map((x) => x.id).join(', ')} is in ${wt.path} now, so no fresh worker was started there`); return null; }
    const dead = (((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === c.worker);
    if (dead && KM.isKilled(env.dataDir, c.worker, dead.pid, dead.pid_created)) { why.push(`${c.worker} was killed by an operator's command as it came back; belay does not replace it`); return null; }
    try {
      const prompt = c.role === 'review' ? await require('./fresh-reviewer.cjs').promptFor(env.core, t) : null; // a fresh re-reviewer is told the findings it is to judge
      const row = await env.spawn({ substrate: spawn.substrate || 'claude-code', worktree: wt.path, task_id: c.task_id, agent_type: spawn.agent_type, ...(spawn.model ? { model: spawn.model } : {}), ...(spawn.effort ? { effort: spawn.effort } : {}), ...(prompt ? { prompt } : {}), worker_id: spawn.worker_id || `${c.role === 'review' ? 'rev' : 'bld'}-${require('node:crypto').randomUUID().slice(0, 8)}` }); // a plan's named spawn id is used in place, as the build and review steps do
      const l = await holder();
      if (l && l.holder === (row && row.id)) return { outcome: 'done', row_ref: `lease:${l.id}`, spawned: row.id };
      why.push(`spawned ${row && row.id}, but it holds no lease on ${c.task_id}`);
      if (env.stop && row && row.id) { try { await env.stop(row.id); } catch { /* the reason below stands */ } }
    } catch (e) {
      if (e && e.code === 'E_PAUSED') return paused('the run was paused as the coder was spawned');
      if (SG.isRefusal(e)) return SG.skipped('the adapter is shutting down as the coder was spawned');
      why.push(`spawn: ${errText(e)}`);
    }
  }
  return null;
}

// A task whose last holder is no longer the dead worker `wid`: whether the plan put a fresh worker in its place, by its own relaunch (or return) step for that worker ->
// 'wait' (the step is still at it), 'ok' (it is done, and the task was not dropped again), 'no' (the task lies open again), or null (no such step for this death: the wake goes).
// A step that ended before the worker's present death was an earlier death's: that worker came back and died again.
function takenOver(x, wid, ctx) {
  const w = (ctx.workers || []).find((r) => r.id === wid);
  const s = stepsOf(ctx.steps, ctx.runId).filter((r) => (r.step === 'relaunch' || r.step === 'return') && r.task_id === x.id && r.worker_id === wid).sort((a, b) => Number(a.seq) - Number(b.seq)).pop();
  if (!s || !w || w.state !== 'dead') return null;
  if (s.outcome === 'started') return 'wait';
  if (s.outcome !== 'done' || !(Number(s.finished_at) >= Number(w.exited_at || w.written_at))) return null;
  return x.state === 'open' && !x.lease ? 'no' : 'ok';
}
// Whether a task the death released lies open with nobody on it: a fresh worker takes one task, and a worker may have held others.
function leftOpen(wid, ctx, ev) {
  const w = (ctx.workers || []).find((r) => r.id === wid), ids = new Set();
  for (const from of [ev, w]) for (const l of (from && Array.isArray(from.leases_released) ? from.leases_released : [])) if (l && l.task_id) ids.add(l.task_id);
  return ctx.tasks.some((t) => ids.has(t.id) && t.state === 'open' && !t.lease);
}

// What the rows say of a dead worker's death, from the rows alone: 'wait' (a relaunch is due or in flight), 'ok' (a relaunch is done and the
// task is held again, by the worker or by a fresh one in its place), 'no' (it cannot be, or was not, relaunched: the wake goes), or null (the
// worker built nothing the plan relaunches). `ctx`: { runId, tasks, steps, polOf(task) -> plan, rootOf(task) -> task, isKilled(workerId) };
// `ev`: the death's event, when there is one.
function verdict(wid, ctx, ev = null) {
  const { runId, tasks, steps } = ctx;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  let wait = false; let no = false; let ok = false;
  for (const x of tasks) {
    if (x.run_id !== runId) continue;
    const work = isReview(x) ? byId.get((Array.isArray(x.depends_on) ? x.depends_on : [])[0]) : x; // a review is relaunched under the plan of the work it judges
    const plan = work && ctx.polOf(work);
    if (!plan || !(isReview(x) ? plan.review : plan.build)) continue;
    if (builderOf(x, steps, runId, x.repairs ? ctx.rootOf(x).id : x.id, ctx.workers) !== wid) {
      const o = takenOver(x, wid, ctx);
      if (o === 'wait') wait = true; else if (o === 'no' || (o === 'ok' && leftOpen(wid, ctx, ev))) no = true; else if (o === 'ok') ok = true;
      continue;
    }
    // A worker that died with an earlier life of the run is the return step's: its wake waits while that step is due or in flight, and is not sent when the step brought the
    // worker back or ended in an exception, which has a wake of its own (E8).
    const back = require('./policy-return.cjs').stepFor((ctx.workers || []).find((r) => r.id === wid), ctx.life, steps, runId, ctx.isKilled && ((w) => ctx.isKilled(w.id)));
    if (back === null || (back && (back.outcome === 'started' || reopened(back)))) { wait = true; continue; }
    if (back && (back.outcome === 'exception' || !(x.state === 'open' && !x.lease))) { ok = true; continue; }
    const last = relaunchesOf(x.id, steps, runId).pop() || null;
    if (x.state === 'open' && !x.lease) {
      if ((ctx.isKilled && ctx.isKilled(wid)) || TE.restartIsVain((ctx.workers || []).find((r) => r.id === wid))) no = true;
      else if (!last || last.outcome === 'started' || reopened(last)) wait = true;
      else no = true; // done and open again is a second death; any other end is a relaunch that did not work
    } else if (last && (last.outcome === 'started' || reopened(last))) wait = true; // the restart takes the task's lease back first: it is held again, and the step has not ended
    else if (last && (last.outcome === 'done' || last.outcome === 'superseded')) ok = true;
  }
  return wait ? 'wait' : no ? 'no' : ok ? 'ok' : null;
}

// The wake side. Called with a poll's events and the task rows (release-eval.cjs enrichWakes). A `death` that waits on a relaunch is kept in
// seen.deathHeld; a death a relaunch handled is dropped and claimed (`dataDir`), so no path returns it later. -> the events to carry on
// with. One policy.list read, only while a death is held or new.
async function holdDeaths({ core, runId, events, seen, tasks, byId, polOf, rootOf, workers = [], dataDir = null, now = Date.now }) {
  const held = seen.deathHeld || (seen.deathHeld = new Map());
  const fresh = events.filter((e) => e.event === 'death' && seen.policyArmed);
  if (!fresh.length && !held.size) return events;
  let steps = null;
  try { steps = await require('./run-digest.cjs').listSteps(core, runId); } catch { steps = null; }
  const out = events.filter((e) => !fresh.includes(e));
  if (!steps) { const all = out.concat(fresh, [...held.values()].map((h) => h.ev)); held.clear(); return all; } // unreadable: nothing is kept back
  let life = null; try { life = core.run && core.run.get ? require('./policy-return.cjs').lifeOf(await core.run.get({})) : null; } catch { /* not known: the ordinary rules */ }
  const ctx = { runId, tasks, steps, polOf, rootOf, workers, life, isKilled: (id) => { const w = (workers || []).find((r) => r.id === id); return !!w && KM.isKilled(dataDir, id, w.pid, w.pid_created); } };
  const drop = (ev) => {
    (seen.relaunched || (seen.relaunched = [])).push({ worker_id: ev.worker_id });
    if (dataDir) { const D = require('./run-digest.cjs'); try { D.claimException({ dataDir, runId, uid: D.wakeUid(ev) }); } catch { /* told once more at worst */ } }
  };
  for (const ev of fresh) {
    const v = verdict(ev.worker_id, ctx, ev);
    if (v === 'wait') held.set(`${ev.worker_id}:${ev.life || ev.seq}`, { ev, since: now() });
    else if (v === 'ok') drop(ev);
    else out.push(ev);
  }
  for (const [k, h] of [...held]) {
    const v = verdict(h.ev.worker_id, ctx, h.ev);
    if (v === 'wait' && now() - h.since < HOLD_MAX_MS) continue;
    held.delete(k);
    if (v === 'ok') drop(h.ev); else out.unshift(h.ev);
  }
  return out;
}

module.exports = { due, run, handedBack, busyIn, freshOne, mayNeed, holdDeaths, verdict, builderOf, builderToRelaunch, MAX_RELAUNCHES, HOLD_MAX_MS };
