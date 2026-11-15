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

const fwd = (p) => String(p || '').split('\\').join('/').replace(/\/+$/, '').toLowerCase();
const stillLine = (still) => (still.length ? ` You still hold ${still.join(', ')}: that work is yours, go on with it.` : ' You hold no other task.');
const sharesClause = (to, sh) => (sh ? ` ${to} works ${sh.path} too, the directory your other task is in: change only the files of the task you still hold.` : '');
const reassigned = (task, to, still = [], sh = null) => `belay: task ${task} is no longer yours: its lease moved to ${to}. Stop work on ${task} now, do not touch the work of ${task} again, and do not call lease_release for it. Anything of ${task} you left uncommitted stays where it is, and ${to} is told.${stillLine(still)}${sharesClause(to, sh)}`;
const cancelled = (task, why, lease, still = []) => `belay: task ${task} was cancelled${why ? ` (${why})` : ''}, and your lease${lease ? ` ${lease}` : ''} on it has ended. Stop work on ${task} now, do not touch the work of ${task} again, and do not call lease_release for it.${stillLine(still)}`;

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
const standDown = (manager, ctx, a) => LM.serial(`worker:${a.worker_id}`, () => standDownNow(manager, ctx, a), `the stand-down of ${a.worker_id} for ${a.task_id}`);

async function standDownNow(manager, ctx, a) {
  const { worker_id, task_id, kind } = a;
  const w = manager._worker(worker_id);
  const out = (o) => ({ worker_id, task_id, ...o });
  const lc = await lostCheck(ctx, worker_id, task_id); // before anything is recorded or sent
  if (lc.answer) return out(lc.answer);
  if (!w) return byRow((id) => ctx.core.worker.get({ worker_id: id }), worker_id, task_id);
  LT.add(w, task_id, { why: kind === 'cancelled' ? `cancelled${a.reason ? `: ${a.reason}` : ''}` : `it was given to ${a.to}` }); // its next resume, restart or Codex turn names the task, even if the read of it fails then (lost-tasks.cjs)
  const { held: still } = await LT.apply(w, ctx.core);
  const shares = sharedTree(w, lc.task, a.to_dir, still);
  const base = { ...(still.length ? { still_holds: still } : {}), recorded: true };
  const { interruptMs, endMs } = MI.bounds();
  const stopIt = async (because) => {
    try {
      const r = await manager.stop({ worker_id, mode: 'graceful', ...(process.env.BELAY_TEST_MODE === '1' ? { timeout_ms: Math.max(1000, endMs) } : {}), by: 'reassign' }); // the stop's own graceful time (test mode shortens it with the interrupt knob), then the exact-pid kill
      if (r && (r.not_stopped || r.may_be_live)) return out({ ...base, how: 'failed', because: `${because}; the stop did not stop it (${r.manual || 'it may still be running'})`, remedy: `belay worker kill ${worker_id} (by exact pid)`, manual: r.manual }); // a refused or outlived kill is not a stop (invariant 5)
      return out({ ...base, how: r && r.already_exited ? 'not_running' : 'stopped', because, ...(still.length ? { also_stopped: still, note: `the stop ended the work on ${still.join(', ')} too: those leases are not renewed and run out, and nothing wakes when they do (a stop is not a death). Send them to another worker with task_assign, or restart ${worker_id} with worker_restart` } : {}) });
    } catch (e) {
      return out({ ...base, how: 'failed', because, remedy: `belay worker kill ${worker_id} (by exact pid)`, error: { code: (e && e.code) || 'E_INTERNAL', message: e && e.message } });
    }
  };
  if (w.state === 'paused' || w.parkRequested) return out({ ...base, how: 'paused', because: `worker ${worker_id} is paused or parked, so it runs nothing; the pause stays, and its resume text names ${task_id} as no longer its own` });
  if (w.launching && w.moveEntry) { w.startAbandoned = true; return out({ ...base, how: 'not_running', because: `worker ${worker_id} is still starting and has not been sent its first message; its start is abandoned` }); } // spawn-move.cjs recheck ends it
  if (!w.child || w.settled) return out({ ...base, how: 'not_running', because: `worker ${worker_id} has no running process; its next turn text names ${task_id} as no longer its own` });
  if (w.substrate === 'codex') return MT.isMid(w) ? stopIt('a Codex turn is a process with no interrupt channel') : out({ ...base, how: 'not_running', because: `Codex worker ${worker_id} is between turns; its next turn text names ${task_id} as no longer its own` });
  if (w.launching && !w.readyAt && !(await W.waitReady(w, endMs))) return stopIt(`the worker was still starting (its first message is written) and was not ready within ${endMs} ms to read a notice`); // an interrupt needs a worker that has finished starting
  const text = kind === 'cancelled' ? cancelled(task_id, a.reason, a.lease_id, still) : reassigned(task_id, a.to, still, shares);
  const stopped = await BG.stopTasks(w, { boundMs: interruptMs }).catch(() => []);
  if (stopped.some((s) => !s.sent || !BG.ended(s.status_after))) return stopIt('a background task the worker started would not stop');
  const bg = stopped.length ? { background_tasks_stopped: stopped.length } : {};
  let m;
  try { m = await manager.message({ worker_id, text, interrupt: true }); } catch (e) {
    if (e && e.code === 'E_PAUSED') return out({ ...base, ...bg, how: 'paused', because: e.message });
    return stopIt(`it did not take the notice: ${e && e.message}`);
  }
  // The notice turn has to finish before the new holder is sent anything. During a compaction the notice is held and written when it ends, as the turn after it: that turn
  // is waited for (waitTurn, not the landed flag, which is the turn before the compaction's), within the same bound.
  const end = m && m.queued ? await W.waitTurn(w, endMs) : await waitTurnOrLanded(w, endMs);
  if (!end) return stopIt(m && m.queued ? `the notice was held for a compaction and the turn that read it did not end within ${endMs} ms` : `the turn that read the notice did not end within ${endMs} ms`);
  if (end.exited) return out({ ...base, ...bg, how: 'not_running', because: `worker ${worker_id} exited while reading the notice` });
  const again = await BG.stopTasks(w, { boundMs: interruptMs }).catch(() => []); // a task the notice turn itself started
  if (again.some((s) => !s.sent || !BG.ended(s.status_after))) return stopIt('a background task the worker started would not stop');
  if (again.length) bg.background_tasks_stopped = (bg.background_tasks_stopped || 0) + again.length;
  return out({ ...base, ...(shares ? { shares_tree: shares } : {}), ...bg, how: m && m.interrupt && m.interrupt.applied ? 'interrupted' : 'told' }); // only a holder that goes on with its other tasks shares the tree; a stopped one does not
}

// What a caller says when the task is withheld from the new holder. The old holder is stopped by a kill on its exact pid; the task is then sent by task_assign to the new holder
// again, which (the lease being the new holder's already) sends the task and moves the record. worker_message does neither, so it is not named.
const remedy = (workerId, to, taskId) => `stop it with belay worker kill ${workerId} (by exact pid; it reaches a worker whose adapter pipe is gone), then call task_assign for ${taskId || 'the task'} to ${to} again, which sends it the task. The task is leased to ${to}, which has NOT been told`;
// A spawn abandoned after the lease moved: the start's dead row released the lease, so the task's state is read from the store (`now`), and the id is used.
const spawnRemedy = (workerId, to, now) => `${now}. Stop ${workerId} with belay worker kill ${workerId} (by exact pid), then task_assign the task to a worker, or spawn again with a NEW worker id (${to} is now a dead row)`;
// The words for a stand-down that did not stand the worker down.
const why = (sd) => `${sd.because}${sd.error && sd.error.message ? `; ${sd.error.message}` : ''}`;
// The line the new holder reads when the old holder goes on with other tasks in the same directory.
const sharedLine = (oldId, sh) => `belay: ${oldId} still works ${sh.still_holds.join(', ')} in this directory (${sh.path}) and goes on with it, so changes there may be ${oldId}'s and not left over from the task you were sent.`;

module.exports = { byRow, channelRefusal, standDown, supersededWorker, leftoverLine, uncommitted, reassigned, cancelled, remedy, spawnRemedy, why, sharedLine };
