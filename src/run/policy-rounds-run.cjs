'use strict';
// policy-rounds-run.cjs — what the round steps of policy-rounds.cjs do once their claim is written (ADR 0074 amendment 8). The same contract as
// policy-steps-run.cjs: existing core calls through the stamped view (`env.core`) and the adapter's assign over it (`env.assign`), an outcome the
// claim is finished with, no worker's words read. A hand-back that went back to its builder is the same task assigned again, so its review and
// its merge go on from that one row; a merge-side fix is a new fix task (`repairs` the work) in the conflicting task's own tree.

const RF = require('./policy-rounds.cjs');
const KM = require('../core/kill-mark.cjs');
const SG = require('./shutdown-gate.cjs');
const BELAY_STOPS = new Set(['retire', 'idle_stop', 'run_close']); // the stopped_by values that are belay's own close: of a worker whose work is done, or of every worker at the run's end (a run carried on with --continue)
const SW = require('./step-wait.cjs');
const steps = () => require('./policy-steps-run.cjs'); // required when a step runs: policy-steps-run.cjs requires this file back
// The way out of a step that failed because its worker was stopped or killed, on work that is open or handed back: task_assign lifts the halt, to any live worker; a
// restart alone lifts nothing, and is needed first only to give the task back to the same worker. policy-wakes.cjs reads these words (the E8 wake keeps the assign whole).
const ASSIGN_IT = 'task_assign the task (worker_restart first to keep this worker)';
// On done work the core refuses that assign (done is final), so the step's row names what lifts the halt there, in explain.cjs's words (the same words as its wake).
async function wayOut(c, env) {
  let t = null;
  try { t = c.task_id ? await env.core.task.get({ task_id: c.task_id }) : null; } catch { /* the row could not be read: the words for work not done */ }
  return (t && t.state === 'done' && require('./policy-wakes.cjs').doneLift(t, c.step).lift) || ASSIGN_IT;
}
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200)}`;

// The worker a step goes to, ready to take it: the builder of a round, or the refuter of a re_review. A worker that is already dead when its step comes due (it died
// after it handed back, so no task of it is open for policy-relaunch.cjs) is not one belay can assign to; the step is its own bound (one revival a step, and the cap
// or the review loop bounds the steps), so it is brought back here: the same worker restarted on its session, else a fresh one of the plan's spawn (`build.spawn`
// for a builder, `review.spawn` for a refuter) in the same tree. An operator's kill is the operator's and is not undone, a Codex worker is never replaced by a Claude
// Code one, and a restart still in flight is waited for (the claim is reopened), never answered with a second worker in the same tree.
// -> { worker } (ready) | { fresh: { tree, agent_type, id } } (to be started WITH the task: giveTask) | { res } (the step's end).
// `treeTask`: the task whose tree a fresh worker starts in.

// Between turns: a Codex row `idle`, or a Claude Code row `running` with mid_turn 0 (null, a row from before the column, is not known to be). The run manager's own record,
// when there is one, is asked too: a turn the row does not show yet, and a background command that still runs after the hand-back (the row's bg_running is written only
// while the worker holds a lease), whose end starts a turn by itself.
function betweenTurns(env, x) {
  if (x.state === 'idle') return true;
  if (x.substrate !== 'claude-code' || x.state !== 'running' || x.mid_turn !== 0 || x.bg_running) return false;
  const rec = env.recordOf ? env.recordOf(x.id) : null;
  return !rec || !(require('./midturn.cjs').isMid(rec) || require('./background.cjs').bgRunning(rec));
}

// The workers that are in `dir` (or inside it, or hold a directory it is inside) and run or can resume: starting, running, idle, paused, stopping. Decided by the worker
// rows, not by leases: a worker with an expired lease in a long tool call, one a hand spawn started with a prompt only, and a parked one that a resume relaunches there are all in the tree.
// Two workers never write in one git worktree, so a worker is not started in a tree where one of these is. A reviewer's change to the tree it judges is flagged at its hand-back, but nothing
// flags one in a tree it only lives in, so it counts too, except a worker whose only unreleased lease is a review of a task whose tree is not `dir`: it is working elsewhere.
// `except`: a worker being replaced that is idle between turns (a Codex builder), not counted. `keep`: an idle worker of the work that is wanted where it is (the reviewer that
// raised a follow-up's findings, who re-checks it): not counted and not collected into `idleKin`, so the stop that clears the tree for a fresh worker leaves it alone.
// `leaveWaiting` (a reviewer is brought back): a live builder of the work that waits between turns stays as it is, as in any review of it: not counted and not stopped.
async function writersIn(env, dir, except = null, workId = null, idleKin = null, keep = null, leaveWaiting = false) {
  const { under } = require('../core/methods-worktree.cjs');
  const related = (p) => typeof p === 'string' && p && (under(p, dir) || under(dir, p));
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  // Who is in a tree is also the holder of its unreleased work lease (core/tree-holder.cjs, the one definition), wherever its folder is.
  const TH = require('../core/tree-holder.cjs');
  const homed = new Set(ws.filter(TH.homeWorker).map((x) => x.id)); // the one rule of core's reviewHolders: a reviewer started in a home folder was in the tree it reviews, as a folder reviewer is, while its review lease is open; a worker elsewhere with a review lease is not
  const leased = new Set([...TH.workLeases(tasks, dir, { around: true }), ...TH.reviewLeases(tasks, dir, { around: true }).filter((x) => homed.has(x.holder))].map((x) => x.holder));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const elsewhere = (t) => !!(t.acceptance && t.acceptance.verdict === true) && Array.isArray(t.depends_on) && t.depends_on.length > 0
    && t.depends_on.every((d) => { const j = byId.get(d); return !!(j && j.worktree && j.worktree.path && !j.worktree.removed_at && !related(j.worktree.path)); });
  // The work's own workers, as the rows record them (the hand-back of the work, its fixes and its reviews): idle with no lease they are between turns, as the builder or
  // refuter being replaced always has been, and are not counted (betweenTurns). Any other worker in the tree, and a family member that is running, paused or stopping, is.
  // A worker in a home folder is in the tree of the task it last handed back (the folder it would have been launched in), so an idle one is kin like a folder worker.
  const HF = require('../core/home-folder.cjs');
  const fold = (x) => (HF.isHome(x.worktree, x.id) ? HF.lastTree(tasks, x) : x.worktree);
  const kin = new Set(tasks.filter((t) => workId && (t.id === workId || (t.depends_on || []).includes(workId) || t.repairs === workId)).map((t) => t.handoff && t.handoff.by).filter(Boolean));
  return ws.filter((x) => {
    // Idle, no lease, and its directory only contains the tree (a parent folder, the checkout the tree was cut from): between turns and not in the tree.
    if (betweenTurns(env, x) && !under(fold(x), dir) && !tasks.some((t) => t.lease && t.lease.holder === x.id)) return false;
    if (x.id === except || !['starting', 'running', 'idle', 'paused', 'stopping'].includes(x.state) || !(related(fold(x)) || leased.has(x.id))) return false;
    if (x.pid_alive === false && x.substrate !== 'codex' && x.state !== 'paused') return false; // a process that is gone and does not resume
    if (kin.has(x.id) && betweenTurns(env, x) && !tasks.some((t) => t.lease && t.lease.holder === x.id)) { if (idleKin && x.id !== except && x.id !== keep && !(leaveWaiting && x.state === 'running')) idleKin.push(x); return false; }
    const held = tasks.filter((t) => t.lease && t.lease.holder === x.id);
    return !(held.length > 0 && held.every(elsewhere));
  });
}

// Before a fresh worker starts in the tree, the work's own idle workers there (no lease) are stopped gracefully, their sessions kept, as the plan retires them after a merge
// (stopped_by `retire`): nothing can then message one into writing beside the fresh worker, and a later round can still revive it when the guard allows. A stop that fails ends the step.
async function settleKin(env, kin, tree) {
  if (!kin.length) return null;
  if (typeof env.stop !== 'function') return steps().exception(`${kin.map((x) => x.id).join(', ')} is idle in ${tree} and this run has no way to stop it, so no second worker is started there`);
  for (const x of kin) {
    try { await env.stop(x.id); } catch (e) { return steps().exception(`${x.id} is idle in ${tree} and could not be stopped (${errText(e)}), so no second worker is started there`); }
  }
  return null;
}

// A builder left waiting can have been woken while its reviewer came up (a restart takes seconds, a slow one several passes): the review is not given out beside a coder at
// work. `w`: the row of the reviewer that was brought back. -> null, or the step's end.
async function wokenBeside(c, env, w, treeTask, label) {
  const dir = w ? await require('./worker-dir.cjs').treeFor(env.core, w, treeTask) : null;
  const woke = dir ? await writersIn(env, dir, w.id, treeTask, null, c.raised || null, true) : [];
  return woke.length ? steps().exception(`${label} ${w.id} was restarted, and ${woke.map((x) => x.id).join(', ')} is in ${dir} and began to work meanwhile, so the review was not given out`) : null;
}

// The same look for a reviewer found ready, only when this step brought it back on an earlier pass (its restart was still coming up then). A first take reads nothing more.
async function lookOnRetake(c, env, w, treeTask, role, label) {
  if (role !== 'refuter' || !env.retaken || !env.restartTried || !w || w.id !== c.worker || !(await env.restartTried(c))) return null;
  return wokenBeside(c, env, w, treeTask, label);
}

async function readyWorker(c, env, treeTask, role = 'builder', label = role) { // `label`: what the worker is called in the step's error
  const S = steps();
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const w = ws.find((x) => x.id === c.worker);
  // A `starting` row is a launch still coming up (a restart's relaunch holds the worker's slot, so a task assigned now is refused E_BUSY after its lease is written): retaken, nothing written.
  if (w && w.state === 'starting' && w.pid_alive !== false) return { res: { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} is starting and is not up yet; the step is taken again once it is` } };
  const av = await S.availability(env, c.worker, label);
  const why = av.text;
  if (!why) { const res = await lookOnRetake(c, env, w, treeTask, role, label); return res ? { res } : { worker: c.worker }; }
  if (av.busy) return { res: S.busyOutcome(c, c.worker, label, av.busy) }; // a live worker on another task is waited for; no other worker takes its place here
  // A restart in progress is not a stop: its old life reads `stopping`/`stopped` with stopped_by `restart` until the new one is up, so the step is taken again shortly (bounded: a row that stays stopped
  // for the restart grace after a restart is one that failed, and is an exception like any other stop).
  if (w && w.stopped_by === 'restart' && (w.state === 'stopping' || w.state === 'stopped') && Date.now() - Number(w.exited_at || w.written_at || 0) < require('./policy-exec.cjs').RESTART_GRACE_MS) return { res: { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} is being restarted and is not up yet; the step is taken again once it is` } };
  // dead: its row says so, or it claims to run and its process is gone (a Codex row between turns is not that: policy-steps-run.cjs unavailable)
  const dead = !!w && (w.state === 'dead' || (w.pid_alive === false && w.substrate !== 'codex' && ['starting', 'running', 'idle'].includes(w.state)));
  // A `stopped` row is brought back only when the row itself says belay made the stop: its stopped_by names the plan's close of merged work (retire), the idle close or the run's end (run_close). A stop by the
  // orchestrator or the operator, a pause, a restart, a row from before the column and an unattributed stop are not undone.
  const belayStopped = !!w && w.state === 'stopped' && BELAY_STOPS.has(w.stopped_by);
  if (!dead && !belayStopped) {
    if (w && w.state === 'stopped') return { res: S.exception(`${label} ${c.worker} stopped by ${w.stopped_by ? w.stopped_by : 'an unrecorded stopper'}; ${await wayOut(c, env)}; belay does not undo that`) };
    return { res: S.exception(why) };
  }
  if (KM.isKilled(env.dataDir, c.worker, w.pid, w.pid_created)) return { res: S.exception(`${label} ${c.worker} killed by an operator's command; ${await wayOut(c, env)}; belay does not undo a kill`) };
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return { res: { outcome: 'skipped', error: 'E_PAUSED: the run is paused; the claim is reopened and the step retaken after the resume' } };
  const tried = [why];
  // One restart per step across reopened claims (a slow launch returns relaunch_in_flight and the step is taken again): the attempt is a claim of its own
  // (policy-exec.cjs restartOnce), so a second pass does not start another while an outage keeps the first from coming up. After it: a fresh worker, or the exception.
  // The restart brings the worker back into its own directory, so it is behind the same guard as a fresh worker: nobody else is working there.
  const dir = env.restart && w && typeof w.worktree === 'string' && w.worktree ? await require('./worker-dir.cjs').treeFor(env.core, w, treeTask) : null; // where it works: its folder, or for a worker in a home folder the task's tree (ADR 0089 piece 1)
  if (dir) {
    const idleKin = [];
    const inTree = await writersIn(env, dir, c.worker, treeTask, idleKin, c.raised || null, role === 'refuter');
    if (inTree.length) return { res: S.exception(`${label} ${c.worker} is ${w.state}, and ${inTree.map((x) => x.id).join(', ')} is in ${dir}, so it is not restarted into the same tree`) };
    const unsettledKin = await settleKin(env, idleKin, dir); // the work's other idle workers there are stopped first, as before a fresh worker
    if (unsettledKin) return { res: unsettledKin };
  }
  let once; try { once = env.restart && env.restartOnce ? await env.restartOnce(c) : true; } catch (e) { if (SG.isRefusal(e)) return { res: SG.skipped(`the adapter is shutting down; ${c.worker} was not restarted and no restart was spent`) }; throw e; } // refused before any claim was written: the next session restarts it once
  if (once === 'recent') return { res: { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} was restarted a moment ago and may not be up yet; the step is taken again shortly` } };
  const again = !once;
  if (again) tried.push(`${c.worker} was already restarted once for this step`);
  if (env.restart && !again) {
    try {
      const rec = await env.restart(c.worker, { nextTask: true }); // the task of this step is given to it once it is up
      if (rec && rec.relaunch_in_flight === true) return { res: { outcome: 'skipped', error: `E_NOT_NOW: ${c.worker} is being restarted and is not up yet; the step is taken again once it is` } };
      const back = await S.availability(env, c.worker, label);
      if (!back.text) { const res = role === 'refuter' ? await wokenBeside(c, env, back.worker, treeTask, label) : null; return res ? { res } : { worker: c.worker }; }
      // A restart gives back the task the worker held when it died (its relaunch): the worker is busy with it, and the step queues behind it as behind any busy worker.
      if (back.busy) return { res: S.busyOutcome(c, c.worker, label, back.busy) };
      tried.push(`restarted, but ${back.text}`);
    } catch (e) {
      if (e && e.code === 'E_PAUSED') return { res: { outcome: 'skipped', error: 'E_PAUSED: the run was paused as the builder was restarted; the claim is reopened and the step retaken after the resume' } };
      if (SG.isRefusal(e)) return { res: SG.skipped(`the adapter is shutting down as ${c.worker} was restarted`) };
      // A restart the manager refused because the old process may still be running carries its remedy in `detail.manual` (the full message is longer than errText keeps).
      tried.push(`restart: ${e && e.detail && e.detail.old_process_may_be_live && e.detail.manual ? `${e.code}: refused, nothing was launched; ${String(e.detail.manual).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200)}` : errText(e)}`);
    }
  } else if (!env.restart) tried.push('this run has no restart path');
  const spec = role === 'refuter' ? c.review : c.build;
  const shared = role !== 'refuter' && !!(spec && spec.share); // a shared builder is the label's one builder: a fresh one in its place would be a second (build-share-run.cjs)
  const spawn = !shared && spec && spec.spawn ? spec.spawn : null;
  const wt = spawn && env.spawn && (role === 'refuter' || w.substrate !== 'codex') ? ((await env.core.task.get({ task_id: treeTask })) || {}).worktree : null;
  const idleKin = [];
  const busyIn = wt && wt.path && !wt.removed_at ? await writersIn(env, wt.path, null, treeTask, idleKin, c.raised || null, role === 'refuter') : [];
  if (busyIn.length) return { res: S.exception(`${label} ${c.worker} is ${w.state === 'dead' || w.state === 'stopped' ? w.state : 'gone'}, and ${busyIn.map((x) => x.id).join(', ')} is in ${wt.path}, so no second worker is started there`) };
  if (!wt || !wt.path || wt.removed_at) return { res: S.exception(`${label} ${c.worker} is ${w.state === 'dead' || w.state === 'stopped' ? w.state : 'gone'}: ${w.substrate === 'codex' ? 'a Codex worker is not replaced by a Claude Code one' : shared ? `a shared builder is not replaced by a fresh one, which would not be that label's builder; amend the task's plan to a build spawn without share, or name a worker with build: { worker }` : !spawn ? `the plan has no ${role === 'refuter' ? 'review' : 'build'} spawn to start another` : !env.spawn ? 'this run has no spawn path' : `${treeTask} has no belay worktree to start a ${role === 'refuter' ? 'reviewer' : 'coder'} in`}; ${tried.slice(1).join('; ')}`) };
  const unsettled = await settleKin(env, idleKin, wt.path);
  if (unsettled) return { res: unsettled };
  return { fresh: { tree: wt.path, agent_type: spawn.agent_type, substrate: spawn.substrate || 'claude-code', model: spawn.model, effort: spawn.effort, id: `${role === 'refuter' ? 'rev' : 'bld'}-${require('node:crypto').randomUUID().slice(0, 8)}` } };
}

// Gives `taskId` to the worker readyWorker chose. A live or restarted one is assigned it with the prompt. A fresh one is started WITH the task (the spawn assigns it
// under the step's claim, and its first message is the task's text and the prompt: a spawn with neither is refused), and is stopped, gracefully, if it did not end up
// holding the task. -> the step's end; `worker_id` names the worker that took it when it was not the one the claim was made for, `spawned` a fresh one (retired like any
// worker a step spawns). `written`: the step already wrote a row (a fix task), so a pause is an exception that names it, not a skip that would write it twice.
async function giveTask(c, env, b, { taskId, ref, prompt = null, pausedOk = false, written = false }) {
  const S = steps();
  const lease = async () => { const l = ((await env.core.task.get({ task_id: taskId })) || {}).lease; return l && l.id ? l : null; };
  if (!b.fresh) {
    const r = await S.handOver(env, { task_id: taskId, worker_id: b.worker, ...(prompt ? { prompt } : {}) }, ref, pausedOk, written ? c : null);
    if (r.outcome === 'done' && !written) { const l = await lease(); if (l) r.row_ref = `lease:${l.id}`; } // the row the step wrote is the lease
    return b.worker !== c.worker ? { ...r, worker_id: b.worker } : r;
  }
  let row;
  try {
    row = await env.spawn({ substrate: b.fresh.substrate || 'claude-code', worktree: b.fresh.tree, task_id: taskId, agent_type: b.fresh.agent_type, ...(b.fresh.model ? { model: b.fresh.model } : {}), ...(b.fresh.effort ? { effort: b.fresh.effort } : {}), worker_id: b.fresh.id, ...(prompt ? { prompt } : {}) });
  } catch (e) {
    if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down as the replacement was started; ${taskId} stands unassigned and the retake gives it out`); // written or not, a skip: the fix and re-review steps take a task left unassigned back in hand
    if (e && e.code === 'E_PAUSED') return written ? S.exception(`the run was paused as the replacement was started; ${taskId} stands unassigned`, ref) : { outcome: 'skipped', error: 'E_PAUSED: the run was paused as the replacement was started; the claim is reopened and the step retaken after the resume' };
    return S.exception(`the replacement could not be started: ${errText(e)}`, ref);
  }
  const id = (row && row.id) || b.fresh.id;
  const l = await lease();
  if (!l || l.holder !== id) {
    if (env.stop) { try { await env.stop(id); } catch { /* the exception below stands */ } } // a worker that holds nothing is not left running in the tree
    return S.exception(`started ${id}, but it holds no lease on ${taskId}; it was stopped`, ref);
  }
  return { outcome: 'done', row_ref: written ? ref : `lease:${l.id}`, worker_id: id, spawned: id };
}

// A Codex worker cannot commit (belay commits its worktree when it hands back), so a round's text to it does not ask for a commit.
const CODEX_WORDS = [
  [', commit, and release the task again.', ', and release the task again.'],
  ['Make sure your work is committed, and release', 'Make sure your changes are in your worktree, and release'],
  ['commit your work in your worktree (git add, git commit), run your checks, and release', 'make sure your changes are in your worktree, run your checks, and release'],
  [RF.LEFTOVERS, 'Do not delete a file of the project because a check or test changed it. Name in your hand-back every changed file that is not your work.'],
  [', run your checks, commit, and release.', ', run your checks, and release.'],
  [', make those checks pass, commit, and release.', ', make those checks pass, and release.'],
];
async function wording(env, workerId, text) {
  if (typeof text !== 'string' || !workerId) return text;
  const w = (((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === workerId);
  return w && w.substrate === 'codex' ? CODEX_WORDS.reduce((t, [a, b]) => t.split(a).join(b), text) : text;
}

// The same task assigned to the worker that handed it back, with belay's reason as the prompt that follows the task text.
async function reassign(c, env) {
  const S = steps();
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur || cur.state !== 'released' || !cur.handoff) return { outcome: 'skipped', error: `${c.task_id} is no longer a released hand-back` };
  if (c.step === 'reask') {
    const b = await readyWorker(c, env, (Array.isArray(cur.depends_on) ? cur.depends_on[0] : null) || c.task_id, 'refuter', 'reviewer'); // a reviewer already dead is brought back, or a fresh one of review.spawn, in the judged work's tree
    if (b.res) return b.res;
    const left = b.fresh ? require('./fresh-reviewer.cjs').uncounted(cur) : ''; // the finding or the reason it has not heard of
    const prompt = b.fresh ? `belay: you are a fresh reviewer: the reviewer ${c.worker} is gone, and its hand-back of review ${c.task_id} carried no verdict belay can count.${left ? ` ${left}` : ''} Judge the work and release the review with your verdict.` : c.prompt;
    return giveTask(c, env, b, { taskId: c.task_id, ref: `task:${c.task_id}`, prompt, pausedOk: true });
  }
  const b = await readyWorker(c, env, c.task_id);
  if (b.res) return b.res;
  return giveTask(c, env, b, { taskId: c.task_id, ref: `task:${c.task_id}`, prompt: await wording(env, b.worker, c.prompt), pausedOk: true });
}

// The evaluation run again where the worker's own was run (the task's tree, else the worker's folder). A re-run that did not finish writes nothing and ends skipped: the plan
// goes on to the fix round with the reason, so a re-run is never an exception of its own.
async function rerun(c, env) {
  const S = steps();
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur || cur.state !== 'released' || !cur.handoff) return { outcome: 'skipped', error: `${c.task_id} is no longer a released hand-back` };
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const w = ws.find((x) => x.id === cur.handoff.by);
  const tree = await require('./task-tree.cjs').treeFor(env.core, c.task_id, w ? w.worktree : null, w || null); // the task's tree first: a worker's folder may be a neutral home, which is no tree; a review's is the tree it judged
  if (!tree) return { outcome: 'skipped', error: `${c.task_id} has no worktree to evaluate in` };
  if (w && w.substrate === 'codex' && !cur.handoff.commit) { // a Codex worker cannot commit: belay does, as before the evaluation that never came (release-eval.cjs), so uncommitted work is not judged
    const k = await require('./handback-commit.cjs').handBack({ ...w }, { core: env.core }, c.task_id);
    if (k && k.made === false && k.error) return { outcome: 'skipped', error: `the hand-back could not be committed, so it was not evaluated: ${S.errText(k.error).slice(0, 300)}` };
  }
  let row;
  try { row = await env.core.task.evaluate({ task_id: c.task_id, worktree: tree, trigger: 'release' }); } catch (e) {
    // A queue refusal says nothing about the work: the claim is reopened (E_NOT_NOW) and the re-run is taken again, not a round that tells the builder to commit.
    if (e && (e.code === 'E_BUSY' || e.code === 'E_TIMEOUT')) return { outcome: 'skipped', error: `E_NOT_NOW: the evaluation could not start (${S.errText(e).slice(0, 120)}); the re-run is taken again` };
    return { outcome: 'skipped', error: `the re-run did not finish: ${S.errText(e)}` };
  }
  return { outcome: 'done', row_ref: `task:${row.id}` };
}

// A merge or rebase needs git writes a Codex sandbox denies, so a conflict or checks fix whose builder is Codex goes to a fresh Claude Code coder in the
// same tree (the step ends with worker_id naming it). With no way to start one, the step is an exception that says so: Codex is not sent what it cannot do.
const NEEDS_GIT = new Set(['fix_conflict', 'fix_checks']);
async function claudeInstead(c, env, w) {
  if (!NEEDS_GIT.has(c.step)) return null;
  const cw = (((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === c.worker);
  if (!cw || cw.substrate !== 'codex') return null;
  const tree = w.worktree && w.worktree.path && !w.worktree.removed_at ? w.worktree.path : null;
  if (!env.spawn || !tree) return { res: steps().exception(`${c.worker} is a Codex worker, whose sandbox cannot merge or rebase, and ${!env.spawn ? 'this run has no spawn path' : `task ${w.id} has no worktree`} to start a Claude Code coder in; the fix was not sent`) };
  const idleCodex = !(await steps().availability(env, c.worker, 'builder')).busy; // a Codex builder between turns is the worker being replaced; one mid-turn on another task is not
  const idleKin = [];
  const busyIn = await writersIn(env, tree, idleCodex ? c.worker : null, w.id, idleKin);
  if (busyIn.length) return { res: steps().exception(`${c.worker} is a Codex worker, whose sandbox cannot merge or rebase, and ${busyIn.map((x) => x.id).join(', ')} is working in ${tree}, so no Claude Code coder is started there`) };
  const unsettled = await settleKin(env, idleKin, tree);
  if (unsettled) return { res: unsettled };
  return { fresh: { tree, agent_type: 'coder', id: `bld-${require('node:crypto').randomUUID().slice(0, 8)}` } };
}

// The task a chain of fixes started from (the one that repairs nothing), at most 20 steps up; w itself when it is not a fix.
async function rootOf(env, w) {
  let t = w;
  for (let i = 0; i < 20 && t && t.repairs; i++) t = (await env.core.task.get({ task_id: t.repairs })) || t;
  return t || w;
}

// A fix task for what the integrate step could not land, worked in the conflicting task's tree by the one who built it.
async function mergeFix(c, env) {
  const S = steps();
  const w = await env.core.task.get({ task_id: c.conflict_task });
  if (!w || w.state !== 'done') return { outcome: 'skipped', error: `${c.conflict_task} is no longer done` };
  // A fix an earlier try of this step wrote and could not hand over for a temporary refusal (step-wait.cjs): the same task is handed over, never a second one.
  const named = c.waitFix ? await env.core.task.get({ task_id: c.waitFix }) : null;
  const live = (named && named.state !== 'cancelled' ? named : null) || null;
  if (live && (live.lease || live.state !== 'open')) return { outcome: 'superseded', row_ref: `task:${live.id}` }; // somebody else took it meanwhile (the orchestrator): as a fix it assigned first
  // The end of a run removes the tree of merged work: the core would refuse the fix (task.create `tree_of`), so no worker is started for it.
  if (!live && w.worktree && w.worktree.removed_at) return S.exception(`E_PRECONDITION: task ${w.id} has no worktree (it was removed), so there is no tree to work the fix in; no worker was started`);
  const b = (await claudeInstead(c, env, w)) || await readyWorker(c, env, w.id);
  if (b.res) return b.res;
  if (live) return giveTask(c, env, b, { taskId: live.id, ref: `task:${live.id}`, written: true });
  // A fresh coder (a Codex builder's replacement, or one for a builder that is gone) never saw the work's spec, so the original ask goes to it whole,
  // once: the root's, since a fix of a fix quotes no earlier round. The builder that holds the task already has it in its context.
  const original = b.fresh ? require('../core/methods-task-fix.cjs').inFull(await rootOf(env, w)) : '';
  const made = await env.core.task.create({
    spec: await wording(env, b.worker, c.spec + original), acceptance: await require('../core/acceptance-scope.cjs').inheritVia(env.core, w.acceptance), files_owned: w.files_owned, depends_on: [w.id], repairs: c.task_id, tree_of: w.id, ...(w.base ? { base: w.base } : {}),
  });
  const ref = `task:${made.id}`;
  if (made.fix_notice) return S.exception(`fix_notice: ${made.fix_notice}`, ref); // past max_fix_rounds since the pass read it: the fix stays unassigned
  const r = await giveTask(c, env, b, { taskId: made.id, ref, written: true });
  // A fix the orchestrator assigned first ends superseded naming the lease; the claim names the task it made instead, which outlives the lease (policy-rounds.cjs mergeAction finds the fix by it).
  return r.outcome === 'superseded' ? { ...r, row_ref: ref } : r;
}

// A pass on a retry, recorded: the row that carries the fact.
async function noteFlaky(c, env) {
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur || cur.state !== 'done' || !(cur.results && cur.results.flaky)) return { outcome: 'skipped', error: `${c.task_id} no longer carries a flaky pass` };
  return { outcome: 'done', row_ref: `task:${cur.id}` };
}

const RUNNERS = { fix_eval: reassign, fix_run: reassign, reask: reassign, rerun_alone: rerun, rerun_eval: rerun, fix_conflict: mergeFix, fix_checks: mergeFix, fix_commit: mergeFix, note_flaky: noteFlaky };

module.exports = { readyWorker, writersIn, lookOnRetake, giveTask, wording, RUNNERS, STEP_NAMES: RF.STEP_NAMES };
