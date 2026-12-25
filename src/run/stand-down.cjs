'use strict';
// stand-down.cjs — a worker that held a task holds it no more (its lease moved to another worker, or the task was cancelled). The run manager does
// the one thing every such move needs, whichever tool or command made it (task_assign, worker_spawn onto a held task, task_cancel, `belay task assign`):
// the store is read first and nothing is done to a worker that still holds the task (how 'holds'); the loss is then recorded on the worker (lost-tasks.cjs, so
// its next resume, restart or Codex turn names it), the worker is told on the channel it has, background tasks it started are stopped, and the NEW holder is
// sent its task only after this answers (lease-move.cjs), so the old holder's turn is over before the new holder starts. A worker that holds other tasks goes
// on with them: when they are in the same tree the answer says so (`shares_tree`) and the new holder is told.
//
//   Claude Code, live    background tasks are stopped (stop_task, as a pause does); the notice goes in with the interrupt option (message-interrupt.cjs:
//                        a running turn is cut, then the text); and the notice turn's own result is waited for, within the bound the interrupt gets. A
//                        turn that does not end, an interrupt not acknowledged, a background task that will not stop, a worker with no live stdin: the
//                        worker is stopped (graceful, then the exact-pid kill the stop already makes). How 'interrupted' or 'told', else 'stopped'.
//                        One that keeps other tasks is asked to end that turn at once, and a second message, sent before this answers, sends it on with what
//                        it holds then (`sent_on`, or `not_sent_on` with the reason); the end of the short turn wakes only when it was not sent on.
//   Codex, mid-turn      a Codex turn is a process with no interrupt channel: it is stopped (session kept). How 'stopped'.
//   Codex, between turns no process runs, and none is started to carry a notice: the loss is recorded and the worker's next turn text names it.
//   Paused or parked     nothing runs; the pause stays; the resume text names the loss. How 'paused'.
//   Not running          dead, stopped or exited: the next launch text names the loss. How 'not_running'.
//   No channel           a worker this manager did not launch: nothing was done, and the caller withholds the task (how 'no_channel').
//   Stop failed          how 'failed' (the stop errored, or answered not_stopped / may_be_live): the caller withholds the task and names a remedy other than the call that failed.
//   Still holds          how 'holds' (the lease did not move, or it ended with no other holder): nothing was done and nothing recorded.
// `reassign` is not in BELAY_STOPS (policy-rounds-run.cjs): a worker stopped here is stopped because it would not take the notice or because
// it was mid-turn on a task that is no longer its own, and a plan step must not revive it onto work it was just taken off; a named worker that
// was stopped this way is an exception with its remedy, like an operator's stop.

const LT = require('./lost-tasks.cjs');
const BG = require('./background.cjs');
const MT = require('./midturn.cjs');
const MI = require('./message-interrupt.cjs');
const { waitTurnOrLanded } = require('./turn-wait.cjs');
const W = require('./worker.cjs');
const LM = require('./lease-move.cjs');
const QT = require('./quiet-turn.cjs');
const P = require('./process.cjs');

const fwd = (p) => String(p || '').split('\\').join('/').replace(/\/+$/, '').toLowerCase();
const stillLine = (still, coming = false) => (still.length ? ` You still hold ${still.join(', ')}: that work stays yours.` : coming ? '' : ' You hold no other task.'); // coming: a task is on its way to it, and its own message follows
const endLine = (still) => (still.length ? ' End this turn now: answer with one line and call no tool. belay then sends you on with that work.' : ''); // the turn has to end within the bound (standDownNow); going on with the work in it would run past it
const goOn = (task, held) => `belay: go on with ${held.join(', ')}, which you still hold, from where you left off. ${task} is no longer yours.`;
const sharesClause = (to, sh) => (sh ? ` ${to} works ${sh.path} too, the directory your other task is in: change only the files of the task you still hold.` : '');
const reassigned = (task, to, still = [], sh = null, coming = false) => `belay: task ${task} is no longer yours: its lease moved to ${to}. Stop work on ${task} now, do not touch the work of ${task} again, and do not call lease_release for it. Anything of ${task} you left uncommitted stays where it is, and ${to} is told.${stillLine(still, coming)}${sharesClause(to, sh)}${endLine(still)}`;
const cancelled = (task, why, lease, still = [], coming = false) => `belay: task ${task} was cancelled${why ? ` (${why})` : ''}, and your lease${lease ? ` ${lease}` : ''} on it has ended. Stop work on ${task} now, do not touch the work of ${task} again, and do not call lease_release for it.${stillLine(still, coming)}${endLine(still)}`;

// Whether a lease a task assignment superseded names a worker to stand down: held by a worker other than the new holder, and not released.
const supersededWorker = (oldLease, newHolder) => (oldLease && oldLease.holder_role === 'worker' && oldLease.released_at == null && oldLease.holder !== newHolder ? oldLease.holder : null);

// A fact the new holder is given: the uncommitted paths in the directory the task's work is in, read after the old holder has really stopped. No holder is named: a
// tree shared by several tasks (tree_of) holds the changes of all of them. Not given when the old holder goes on writing there (`shares_tree`: sharedLine says that instead).
function leftoverLine(dir, paths) {
  if (!paths || !paths.length) return '';
  const shown = paths.slice(0, 20).join(', ');
  return `belay: ${dir} already has uncommitted changes: ${shown}${paths.length > 20 ? `, and ${paths.length - 20} more` : ''} (${paths.length} path${paths.length === 1 ? '' : 's'}). They were left in place.`;
}

// The uncommitted paths of the task's own tree, else of the directory the old holder worked in. { dir, paths } or null when git cannot say.
async function uncommitted(task, holderDir) {
  const rec = task && task.worktree;
  const dir = (rec && rec.path && !rec.removed_at ? rec.path : null) || holderDir || null;
  if (!dir) return null;
  try { return { dir, paths: await require('../core/git.cjs').dirtyPaths(dir) }; } catch { return null; }
}

// A worker this manager did not launch (another adapter's, or one of an earlier run): nothing can be sent to it from here, so its row says whether anything runs.
// A dead, stopped, idle or parked one is no risk and its owner's next launch text names the loss; anything else has no channel (the caller withholds the task).
async function byRow(getRow, workerId, taskId) {
  let row = null;
  try { row = await getRow(workerId); } catch { /* unknown: no channel below */ }
  const st = row && row.state;
  const out = (o) => ({ worker_id: workerId, task_id: taskId, ...o });
  if (st === 'dead' || st === 'stopped' || st === 'forgotten' || st === 'idle') return out({ how: 'not_running', because: `its row says ${st}, so nothing of it runs` });
  if (st === 'paused') return out({ how: 'paused', because: 'its row says paused, so it runs nothing' });
  return out({ how: 'no_channel', because: `worker ${workerId} was not launched by this session, so belay has no channel to it` });
}

// The store, not the caller, says the worker no longer holds the task: the pipe method is the operator's and takes its params unchecked. { task } when the worker does not
// hold it (its lease is another's, or the task is cancelled); otherwise { answer }, the answer to give.
async function lostCheck(ctx, workerId, taskId) {
  let t;
  try { t = await ctx.core.task.get({ task_id: taskId }); } catch (e) { return { answer: { how: 'failed', because: `the task could not be read to check that ${workerId} no longer holds it (${(e && e.message) || e}), so nothing was done`, error: { code: (e && e.code) || 'E_INTERNAL', message: e && e.message } } }; }
  const j = LT.judge({ id: workerId }, t);
  if (j.kind === 'lost' || (t && t.state === 'cancelled')) return { task: t };
  return { answer: { how: 'holds', because: j.kind === 'held' ? `worker ${workerId} still holds ${taskId} (its lease did not move): nothing was done` : `no other worker holds ${taskId} and it is not cancelled: nothing to stand ${workerId} down from` } };
}

// A spawn onto a held task is decided before it writes anything (the manager's check-only phase): a holder this manager did not launch, whose row may be running, cannot be
// told to stop, so the spawn is refused with no lease moved, no row and no id used. null when the spawn may go on (the move itself then stands the holder down).
async function channelRefusal(manager, ctx, taskId, newId, read = null) {
  let t = read; // the task the spawn already read to place its worker (home.cjs plan), else read here
  if (!t) { try { t = await ctx.core.task.get({ task_id: taskId }); } catch { return null; } } // the assignment's own check reports a task that cannot be read
  const old = supersededWorker(t && t.lease, newId);
  if (!old || manager._worker(old)) return null;
  const r = await byRow((id) => ctx.core.worker.get({ worker_id: id }), old, taskId);
  if (r.how !== 'no_channel') return null;
  return { code: 'E_PRECONDITION', message: `worker ${newId} was not started: task ${taskId} is held by ${old}, ${r.because}, so it cannot be told to stop and may still be writing. Nothing was written: no lease moved, no row, and ${newId} is free to use. Stop ${old} with belay worker kill ${old} (by exact pid; it reaches a worker whose adapter pipe is gone), then spawn again`, detail: { worker_id: newId, task_id: taskId, previous_holder: r } };
}

// The old holder goes on with the tasks it still holds, in its own directory. A lost task with a recorded tree is in it (a task with a tree goes only to a worker running
// there); one without is in it when the new holder's directory is the old holder's.
function sharedTree(w, task, toDir, still) {
  if (!still.length || !w.worktree) return null;
  const rec = task && task.worktree;
  const home = require('./worker-dir.cjs').isHome(w); // a worker in its home folder works in its tasks' trees: the shared directory is the task's tree, and a home is shared with nobody
  const live = rec && rec.path && !rec.removed_at;
  const same = live ? true : !home && !!toDir && fwd(toDir) === fwd(w.worktree);
  return same ? { path: home ? rec.path : w.worktree, still_holds: still } : null;
}

// manager: the run manager (message, stop, _worker); ctx: its context (core). a: { worker_id, task_id, kind: 'reassigned'|'cancelled', to?, to_dir?, reason?, lease_id? }.
// One stand-down of a worker at a time: a worker has one interrupt in flight, so a second task of the same worker waits behind the first and the worker reads two notices in order.
const standDown = (manager, ctx, a) => LM.serial(`worker:${a.worker_id}`, () => standDownNow(manager, ctx, a).finally(() => QT.settleEnd(manager._worker(a.worker_id), false)), `the stand-down of ${a.worker_id} for ${a.task_id}`);

// The tasks of `c` (lost-tasks.cjs compare), which the store says the worker holds, that belay has also handed to it under the lease they have now: the manager notes that lease on
// the record when the task's delivery begins (manager.cjs retask, spawn-move.cjs), after its previous holder has stood down, and at a relaunch (restart.cjs). A lease alone is not
// enough: told to go on with such a task, the worker would start beside that holder.
const handedTo = (w, c) => (w.leaseSet instanceof Map ? c.held.filter((id) => { const l = c.leases.get(id); return [...w.leaseSet.values()].some((e) => e.task_id === id && (!l || !l.lease_id || e.lease_id === l.lease_id)); }) : c.held);
// What the answer says of a held task that no message named, so that none drops out unseen.
const notHanded = (id, tasks) => (tasks.length ? { not_handed_over: { tasks, next: `leased to ${id}, which has not been sent it yet and was not told to go on with it: its own message follows. If none comes, call task_assign for it again, and worker_message if that says it was sent before` } } : {});

// The worker has read the notice and its turn is over: it is sent on with the tasks it holds now, read again (another move may have taken one meanwhile; its own notice
// waits behind this). -> what the answer says: { still_holds, sent_on }, { still_holds, not_sent_on: { tasks, reason, next } }, { still_holds } when no task handed to it is
// left, or { gone: reason, tasks } when its process has ended or is being stopped.
async function sendOn(manager, ctx, w, taskId, still, end) {
  const c = await LT.compare(w, ctx.core);
  const held = c.held.filter((id) => id !== taskId), unread = still.filter((id) => c.unknown.includes(id)), mine = handedTo(w, c).filter((id) => id !== taskId);
  const not = (tasks, reason, code = null) => {
    const paused = code === 'E_PAUSED' || w.state === 'paused' || !!w.parkRequested, again = !!w.op && w.op.name === 'restart'; // both keep the worker: a later text names its work
    if (!paused && !again && (!w.child || w.settled || !P.pidAlive(w.pid) || (w.op && w.op.name === 'stop'))) return { gone: reason, tasks };
    return { still_holds: held.length ? held : tasks, not_sent_on: { tasks, reason, ...(paused ? { paused } : again ? { restarting: again } : {}), next: paused ? `${w.id} is paused: its resume text names this work` : again ? `${w.id} is being restarted: its first text names this work` : `${w.id} still holds this work and may be waiting: worker_message tells it to go on` } };
  };
  if (!mine.length) return unread.length ? not(unread, 'its tasks could not be read') : { still_holds: held.length ? held : undefined };
  if (end.is_error || w.turnError) return not(mine, 'the turn that read the notice ended in an error');
  try { await manager.message({ worker_id: w.id, text: goOn(taskId, mine), sent_on: true }); } catch (e) { return not(mine, `${(e && e.message) || e}`, e && e.code); }
  return { still_holds: held, sent_on: mine };
}

async function standDownNow(manager, ctx, a) {
  const { worker_id, task_id, kind } = a;
  const w = manager._worker(worker_id);
  const out = (o) => ({ worker_id, task_id, ...o });
  const lc = await lostCheck(ctx, worker_id, task_id); // before anything is recorded or sent
  if (lc.answer) return out(lc.answer);
  if (!w) return byRow((id) => ctx.core.worker.get({ worker_id: id }), worker_id, task_id);
  LT.add(w, task_id, { why: kind === 'cancelled' ? `cancelled${a.reason ? `: ${a.reason}` : ''}` : `it was given to ${a.to}` }); // its next resume, restart or Codex turn names the task, even if the read of it fails then (lost-tasks.cjs)
  const now = await LT.apply(w, ctx.core), all = now.held, still = handedTo(w, now); // still: what the worker knows it has; a task on its way to it is not named
  const shares = sharedTree(w, lc.task, a.to_dir, still);
  const base = { ...(all.length ? { still_holds: all } : {}), recorded: true };
  const { interruptMs, endMs } = MI.bounds();
  const stopIt = async (because) => {
    QT.settleEnd(w, false); // first: the stop waits for the worker's queue, and the end of the notice's turn, should it come now, waits there for this
    if (a.by_operator === true && w.evaluation) w.evaluation.operatorMove = true; // the orchestrator does not read this answer: the record of the cut checks wakes it (release-eval.cjs)
    try {
      const r = await manager.stop({ worker_id, mode: 'graceful', ...(process.env.BELAY_TEST_MODE === '1' ? { timeout_ms: Math.max(1000, endMs) } : {}), by: 'reassign' }); // the stop's own graceful time (test mode shortens it with the interrupt knob), then the exact-pid kill
      const cut = r && r.not_checked ? { not_checked: r.not_checked } : {}; // other work it had handed back, whose checks the stop cut (cut-checks.cjs)
      if (r && (r.not_stopped || r.may_be_live)) return out({ ...base, ...cut, how: 'failed', because: `${because}; the stop did not stop it (${r.manual || 'it may still be running'})`, remedy: `belay worker kill ${worker_id} (by exact pid)`, manual: r.manual }); // a refused or outlived kill is not a stop (invariant 5)
      return out({ ...base, ...cut, how: r && r.already_exited ? 'not_running' : 'stopped', because, ...(all.length ? { also_stopped: all, note: `the stop ended the work on ${all.join(', ')} too: those leases are not renewed and run out, and nothing wakes when they do (a stop is not a death). Send them to another worker with task_assign, or restart ${worker_id} with worker_restart` } : {}) });
    } catch (e) {
      return out({ ...base, how: 'failed', because, remedy: `belay worker kill ${worker_id} (by exact pid)`, error: { code: (e && e.code) || 'E_INTERNAL', message: e && e.message } });
    }
  };
  if (w.state === 'paused' || w.parkRequested) return out({ ...base, how: 'paused', because: `worker ${worker_id} is paused or parked, so it runs nothing; the pause stays, and its resume text names ${task_id} as no longer its own` });
  if (w.launching && w.moveEntry) { w.startAbandoned = true; return out({ ...base, how: 'not_running', because: `worker ${worker_id} is still starting and has not been sent its first message; its start is abandoned` }); } // spawn-move.cjs recheck ends it
  if (!w.child || w.settled) return out({ ...base, how: 'not_running', because: `worker ${worker_id} has no running process; its next turn text names ${task_id} as no longer its own` });
  if (w.substrate === 'codex') return MT.isMid(w) ? stopIt('a Codex turn is a process with no interrupt channel') : out({ ...base, how: 'not_running', because: `Codex worker ${worker_id} is between turns; its next turn text names ${task_id} as no longer its own` });
  if (w.launching && !w.readyAt && !(await W.waitReady(w, endMs))) return stopIt(`the worker was still starting (its first message is written) and was not ready within ${endMs} ms to read a notice`); // an interrupt needs a worker that has finished starting
  const text = kind === 'cancelled' ? cancelled(task_id, a.reason, a.lease_id, still, all.length > 0) : reassigned(task_id, a.to, still, shares, all.length > 0);
  const stopped = await BG.stopTasks(w, { boundMs: interruptMs }).catch(() => []);
  if (stopped.some((s) => !s.sent || !BG.ended(s.status_after))) return stopIt('a background task the worker started would not stop');
  const bg = stopped.length ? { background_tasks_stopped: stopped.length } : {};
  let m;
  try { m = await manager.message({ worker_id, text, interrupt: true, stand_down: true, ...(still.length ? { then_on: true } : {}) }); } catch (e) {
    if (e && e.code === 'E_PAUSED') return out({ ...base, ...bg, how: 'paused', because: e.message });
    return stopIt(`it did not take the notice: ${e && e.message}`);
  }
  // The notice turn has to finish before the new holder is sent anything.
  const end = await waitTurnOrLanded(w, endMs);
  if (!end) return stopIt(`the turn that read the notice did not end within ${endMs} ms`);
  if (end.exited) return out({ ...base, ...bg, how: 'not_running', because: `worker ${worker_id} exited while reading the notice` });
  const again = await BG.stopTasks(w, { boundMs: interruptMs }).catch(() => []); // a task the notice turn itself started
  if (again.some((s) => !s.sent || !BG.ended(s.status_after))) return stopIt('a background task the worker started would not stop');
  if (again.length) bg.background_tasks_stopped = (bg.background_tasks_stopped || 0) + again.length;
  const on = still.length ? await sendOn(manager, ctx, w, task_id, still, end) : {};
  if (on.gone) { // no longer there to go on: reported as a holder that stopped, once it really has, so nobody is told that it still writes here
    QT.settleEnd(w, false); // as in stopIt: the worker's queue waits for this
    if (w.op && w.op.name === 'stop') return stopIt(`the worker was being stopped before it could be sent on with its other work`); // the stop in progress, shared: its proof is the answer's
    await W.waitExit(w, endMs);
    return out({ ...base, ...bg, how: 'not_running', because: `worker ${worker_id} ended after it had read the notice, before it could be sent on with its other work`, also_stopped: on.tasks, note: `nobody works on ${on.tasks.join(', ')} now. Send that work to another worker with task_assign, or restart ${worker_id} with worker_restart` });
  }
  const sharing = on.sent_on || (on.not_sent_on && on.not_sent_on.tasks);
  const sharesNow = shares && sharing ? { ...shares, still_holds: sharing, ...(on.sent_on ? {} : { waiting: true }) } : null;
  const left = ('still_holds' in on ? on.still_holds || [] : all).filter((id) => !(sharing || []).includes(id));
  return out({ ...base, ...on, ...notHanded(worker_id, left), ...(sharesNow ? { shares_tree: sharesNow } : {}), ...bg, how: m && m.interrupt && m.interrupt.applied ? 'interrupted' : 'told' }); // only a holder that goes on with its other tasks shares the tree; a stopped one does not
}

// What a caller says when the task is withheld from the new holder. The old holder is stopped by a kill on its exact pid; the task is then sent by task_assign to the new holder
// again, which (the lease being the new holder's already) sends the task and moves the record. worker_message does neither, so it is not named.
const remedy = (workerId, to, taskId) => `stop it with belay worker kill ${workerId} (by exact pid; it reaches a worker whose adapter pipe is gone), then call task_assign for ${taskId || 'the task'} to ${to} again, which sends it the task. The task is leased to ${to}, which has NOT been told`;
// A spawn abandoned after the lease moved: the start's dead row released the lease, so the task's state is read from the store (`now`), and the id is used.
const spawnRemedy = (workerId, to, now) => `${now}. Stop ${workerId} with belay worker kill ${workerId} (by exact pid), then task_assign the task to a worker, or spawn again with a NEW worker id (${to} is now a dead row)`;
// The words for a stand-down that did not stand the worker down.
const why = (sd) => `${sd.because}${sd.error && sd.error.message ? `; ${sd.error.message}` : ''}`;
// The line the new holder reads when the old holder goes on with other tasks in the same directory, or still holds them there (`waiting`: it was not sent on).
const sharedLine = (oldId, sh) => `belay: ${oldId} still ${sh.waiting ? 'holds' : 'works'} ${sh.still_holds.join(', ')} in this directory (${sh.path})${sh.waiting ? '' : ' and goes on with it'}, so changes there may be ${oldId}'s and not left over from the task you were sent.`;

module.exports = { byRow, channelRefusal, standDown, supersededWorker, leftoverLine, uncommitted, reassigned, cancelled, remedy, spawnRemedy, why, sharedLine };
