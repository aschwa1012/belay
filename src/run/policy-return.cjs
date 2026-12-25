'use strict';
// policy-return.cjs — the `return` step: when a run is carried on (`belay run --continue`), the plan brings back a worker that the end of the run took from
// a task it had not finished: stopped in order (`run_close`), or dead with the run. The end was not the worker's failure, so this is not the one
// relaunch a death within a life gets (policy-relaunch.cjs), which leaves these workers to this step.
//   - One try for a worker in each life of the run: the claim's key names the worker and the epoch its life began at.
//   - The worker holds its task already, or gets it back as it starts, and goes on with its first message. So its tree is looked at BEFORE it starts, and again
//     once it is up; if somebody began to work there meanwhile it is stopped again.
//   - It runs beside the pass (policy-exec.cjs), one return at a time: a slow start holds no other step back.
//   - A return that fails is an exception (E8), not a quiet skip as a relaunch may be: no death wake of this life follows that would tell the orchestrator.
// Never: a worker somebody stopped, paused or killed, one that never became ready (no session), one with no unfinished task of the plan's.

const fs = require('node:fs');
const PR = require('./policy-relaunch.cjs');
const SG = require('./shutdown-gate.cjs');
const KM = require('../core/kill-mark.cjs');
const RL = require('../core/run-lives.cjs');

const STEP = 'return';
const UP_WAIT_MS = 120000; // a restart answers after 30 s though the launch goes on; the launch's own window is 60 s
const POLL_MS = 500;
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const firstDep = (t) => (Array.isArray(t.depends_on) ? t.depends_on : [])[0];
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 300)}`;

// The present life of a run that was carried on, { epoch, since }, or null for a run in its first life. `got`: run.get's answer.
const lifeOf = (got) => { const lives = RL.livesOf(got && got.epochs); const f = lives.length > 1 ? lives[lives.length - 1][0] : null; return f ? { epoch: Number(f.epoch), since: Number(f.written_at) } : null; };

// Whether the end of an earlier life took this worker, and it can be brought back at all.
function takenByEnd(w, life, isKilled) {
  if (!w || !life || !w.session_id || !(w.state === 'dead' || (w.state === 'stopped' && w.stopped_by === 'run_close'))) return false;
  const at = w.exited_at == null ? w.written_at : w.exited_at;
  return Number(at) <= life.since && !(typeof isKilled === 'function' && isKilled(w));
}

// The plan a task is worked under: its own or its root's; a review's is the plan of the work it judges, or its own when the orchestrator made it with a step.
function planFor(x, byId) {
  const D = require('./policy-due.cjs'), PW = require('./policy-wakes.cjs');
  const work = isReview(x) ? byId.get(firstDep(x)) : x;
  const p = isReview(x) && !require('./made-review.cjs').isMade(x) ? work && D.planOf(work, byId) : D.planOf(x, byId);
  return p && (isReview(x) ? p.plan.review : p.plan.build) ? { ...p, root: PW.rootOf(work || x, byId) } : null;
}

// The worker the plan gave `x` and that the end took from it, else null.
function workerFor(x, p, snap) {
  const holder = x.lease && x.lease.holder_role === 'worker' ? x.lease.holder : null;
  if (!(x.state === 'open' && !x.lease) && !(x.state === 'assigned' && holder)) return null;
  const wid = PR.builderOf(x, snap.steps, snap.runId, p.root.id, snap.workers);
  if (!wid || (holder && holder !== wid)) return null;
  const w = snap.workers.find((r) => r.id === wid);
  return takenByEnd(w, snap.life, snap.isKilled) ? w : null;
}

// The returns due on a snapshot (`life` and `workers` among its rows; without them, none), one for each worker.
function list(snap) {
  if (!snap.life || !Array.isArray(snap.workers)) return [];
  const byId = new Map((snap.tasks || []).map((t) => [t.id, t])), out = new Map();
  for (const x of snap.tasks || []) {
    if (x.run_id !== snap.runId || x.state === 'done' || x.state === 'cancelled') continue;
    const p = planFor(x, byId), w = p && workerFor(x, p, snap);
    if (!w || out.has(w.id)) continue;
    const cfg = isReview(x) ? require('./review-panel.cjs').entryOf(p.plan, snap.steps, snap.tasks, w.id) : p.plan.build;
    out.set(w.id, { step: STEP, task_id: x.id, root_id: p.root.id, trigger: { table: 'worker', id: `${w.id}@${snap.life.epoch}`, seq: 0 }, policy_rev: p.rev, worker: w.id, role: isReview(x) ? 'review' : 'build', cfg, tree_task: isReview(x) ? firstDep(x) || x.id : x.id });
  }
  return [...out.values()];
}

// What a death's wake needs to know (policy-relaunch.cjs verdict): undefined when no return speaks for worker `w`, else its step's row, or null while it is still due.
function stepFor(w, life, steps, runId, isKilled) {
  const own = life ? (steps || []).filter((s) => s.run_id === runId && s.step === STEP && s.trigger_id === `${w && w.id}@${life.epoch}`).pop() : null;
  return own || (takenByEnd(w, life, isKilled) ? null : undefined);
}

const ago = (ms) => (ms >= 86400000 ? `${Math.round(ms / 86400000)} d` : ms >= 3600000 ? `${Math.round(ms / 3600000)} h` : `${Math.round(ms / 60000)} min`);
// What the worker is told beyond the ordinary resume text.
function noteFor(w, now = Date.now()) {
  const gap = now - Number(w.exited_at);
  return `The run had ended and goes on now${gap >= 60000 ? `, ${ago(gap)} later` : ''}. Before you go on, look at your tree (git status, git log): someone may have changed it. A command you had running is gone.`;
}

const failed = (error) => ({ outcome: 'exception', error });
const paused = (why) => ({ outcome: 'skipped', error: `E_PAUSED: ${why}; the claim is reopened and the step retaken after the resume` });

async function run(c, env) {
  const rowOf = async () => (((await env.core.worker.list({})) || {}).workers || []).find((r) => r.id === c.worker) || null;
  const task = (id) => env.core.task.get({ task_id: id });
  const lift = 'worker_restart brings it back, or task_assign gives the task to another worker';
  const w = await rowOf(), t = await task(c.task_id);
  if (!w || !(w.state === 'dead' || w.state === 'stopped')) return { outcome: 'skipped', error: `${c.worker} is ${w ? w.state : 'gone'}: it was brought back or taken meanwhile` };
  if (!env.restart) return failed(`${c.worker} was not brought back: this run has no restart path; ${lift}`);
  // The tree, by the task that has it: a restart would succeed in a folder that is gone.
  const wt = (await task(c.tree_task)).worktree || (await task(c.root_id)).worktree;
  if (wt && wt.path && (wt.removed_at || !fs.existsSync(wt.path))) return failed(`${c.worker} was not brought back: the tree of ${c.task_id} is gone (${wt.path}); task_cancel it and task_create the work again`);
  const dir = wt && wt.path ? wt.path : await require('./worker-dir.cjs').treeFor(env.core, w, c.tree_task);
  // Who works in the tree. Reviewers of one work judge it side by side, so another one with its review open is no reason to keep a reviewer out.
  const busyIn = async () => {
    if (!dir) return [];
    const others = await require('./policy-rounds-run.cjs').writersIn(env, dir, c.worker, c.root_id, null, null, c.role === 'review');
    if (c.role !== 'review' || !others.length) return others;
    const held = ((await env.core.task.list({})) || {}).tasks.filter((x) => x.lease && x.lease.holder_role === 'worker');
    return others.filter((o) => { const mine = held.filter((x) => x.lease.holder === o.id); return !(mine.length && mine.every(isReview)); });
  };
  const names = (xs) => xs.map((x) => x.id).join(', ');
  const before = await busyIn();
  if (before.length) return failed(`${c.worker} was not brought back: ${names(before)} is in ${dir}; ${lift}`);

  const why = [], began = Date.now();
  // `spawned`: a worker the plan spawned is closed when its work is merged, as before; the adapter that remembered it went with the earlier life. A shared one stays.
  const back = (ref) => ({ outcome: 'done', row_ref: ref, ...(c.cfg && c.cfg.spawn && !c.cfg.share ? { spawned: c.worker } : {}) });
  // What the user did to the worker while it came up stands, and is told by its own wake or by the user's resume: a kill, a stop, a pause. -> the step's end, or null.
  const theirs = async (r) => {
    if (!r) return null;
    if (KM.isKilled(env.dataDir, c.worker, r.pid, r.pid_created)) return { outcome: 'skipped', error: `${c.worker} was killed by an operator's command as it came back; belay does not undo it` };
    if (r.state === 'stopped' && r.seq !== w.seq && r.stopped_by !== 'run_close' && r.stopped_by !== 'restart') return { outcome: 'skipped', error: `${c.worker} was stopped by ${r.stopped_by || 'someone'} as it came back` };
    if (r.state !== 'paused') return null;
    const l = (await task(c.task_id)).lease;
    return l && l.holder === c.worker ? back(`lease:${l.id}`) : { outcome: 'skipped', error: `${c.worker} was paused as it came back; the resume brings it up` };
  };
  try {
    const rec = await env.restart(c.worker, { note: noteFor(w) });
    // A restart that answered before its launch had ended (`relaunch_in_flight`) is waited for: until the row changes, it still says how the worker was before.
    const launching = (r) => { const m = env.recordOf ? env.recordOf(c.worker) : null; return r.state === 'starting' || !!(m && m.restartInFlight) || (!m && !!rec && rec.relaunch_in_flight === true && r.seq === w.seq); };
    let up = await rowOf();
    for (const end = began + UP_WAIT_MS; up && up.state !== 'paused' && launching(up) && Date.now() < end;) { await new Promise((r) => setTimeout(r, POLL_MS)); up = await rowOf(); }
    const user = await theirs(up); if (user) return user;
    if (up && up.state !== 'paused' && launching(up)) return failed(`${c.worker} was still coming up after ${UP_WAIT_MS / 1000} s; look at it in status before anything else: ${lift}`); // it may yet come: nobody is started beside it
    if (up && ['running', 'idle'].includes(up.state)) {
      let t2 = await task(c.task_id);
      if (PR.handedBack(t2, c.worker, began)) return back(`task:${t2.id}`); // the restart waits for the first turn: a worker that was nearly finished has handed its work in
      const woke = await busyIn();
      if (woke.length) {
        let stopped = 'and was stopped again'; try { await env.stop(c.worker); } catch (e) { stopped = `and could not be stopped (${errText(e)})`; }
        return failed(`${c.worker} came back, but ${names(woke)} had begun to work in ${dir} meanwhile, ${stopped}; ${lift}`);
      }
      if (t2.state === 'open' && !t2.lease) { try { await env.assign({ task_id: c.task_id, worker_id: c.worker }); } catch (e) { why.push(`${c.task_id} could not be given back: ${errText(e)}`); } }
      t2 = await task(c.task_id);
      if (PR.handedBack(t2, c.worker, began)) return back(`task:${t2.id}`);
      const l = t2.lease;
      if (l && l.holder === c.worker) return back(`lease:${l.id}`);
      const late = await theirs(await rowOf()); if (late) return late;
      why.push(l ? `${c.task_id} is held by ${l.holder} now` : `it holds no lease on ${c.task_id}`);
      if (env.stop) { try { await env.stop(c.worker); why.push('it was stopped again'); } catch (e) { why.push(`it could not be stopped: ${errText(e)}`); } }
      return failed(`${c.worker} came back, but ${why.join('; ')}; ${lift}`);
    }
    why.push(`${c.worker} did not come up (${up ? up.state : 'no row'})`);
  } catch (e) {
    if (e && e.code === 'E_PAUSED') return paused(`the run was paused as ${c.worker} was brought back`);
    if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down as ${c.worker} was brought back`);
    why.push(`restart: ${errText(e)}`);
  }
  // A start that failed ends in a dead row, which releases the task: a fresh worker of the plan's spawn takes it, as after a death. A task still held is not taken over,
  // a worker the user killed or stopped meanwhile is not replaced, and nobody is started beside somebody who began to work in the tree.
  const user = await theirs(await rowOf()); if (user) return user;
  const now = await task(c.task_id);
  if (PR.handedBack(now, c.worker, began)) return back(`task:${now.id}`);
  const woke = await busyIn();
  if (woke.length) why.push(`${names(woke)} is in ${dir} now, so no fresh worker was started there`);
  const fresh = !woke.length && now.state === 'open' && !now.lease ? await PR.freshOne(c, env, now, why) : null;
  return fresh || failed(`${c.worker} was not brought back: ${why.join('; ')}; ${lift}`);
}

module.exports = { STEP, lifeOf, list, stepFor, takenByEnd, noteFor, run };
