'use strict';
// spawn-move.cjs — the task a spawn is started on: it is assigned to the new worker (the lease may move off a worker that held it, which stands down first), and
// the head of the worker's first message is built from the answer. The spawn keeps the task's place in the lease-move queue (lease-move.cjs) from the assignment until its
// first message is written or the start ends (`release`, called by the manager), so no other move of the task runs in between; `recheck` reads the lease again just
// before the process is launched and just before the first message is written, and a grant that moved abandons the start.

const { fail } = require('./errors.cjs');
const LM = require('./lease-move.cjs');

// w: the new worker's record; ctx: the manager's context. Returns the head text of the first message ('' when the resume line cannot be read).
async function taskHead(w, ctx) {
  const h = await LM.hold(w.taskId, `worker_spawn ${w.id}`);
  w.moveEntry = h; // given back by release(w): after the first message, or when the start fails
  try { return await move(w, ctx); } catch (e) { release(w); throw e; }
}

function release(w) { const h = w && w.moveEntry; if (h) { w.moveEntry = null; h.release(); } }

// The start is abandoned: the grant this spawn made is not the task's lease any more. The start's dead row releases whatever lease the worker still holds.
function stale(w, g) {
  fail('E_PRECONDITION', `worker ${w.id} was not started: ${g.reason}. The abandoned start releases whatever lease it still holds and nothing was sent to ${w.id}; spawn again with a NEW worker id (${w.id} is now a dead row) or task_assign the task to a worker`, { worker_id: w.id, task_now: g.now, state_stated: true });
}

// Called by the manager before the launch and before the first message is written: the grant must still stand.
async function recheck(w, ctx) {
  if (w.startAbandoned) fail('E_PRECONDITION', `worker ${w.id} was not started: task ${w.taskId} moved to another worker while it was starting, and the start was abandoned before its first message. Spawn again with a NEW worker id (${w.id} is now a dead row) or task_assign the task to a worker`, { worker_id: w.id, state_stated: true });
  if (!w.grantedLease) return;
  const g = await LM.stillGranted(() => ctx.core.task.get({ task_id: w.grantedTask }), w.grantedLease);
  if (!g.ok) stale(w, g);
}

async function move(w, ctx) {
  let head = '';
  const assigned = await (w.assignCore || ctx.core).task.assign({ task_id: w.taskId, worker_id: w.id }); // a policy step's spawn assigns through its stamped view
  w.runPaused = (assigned && assigned.run_paused) || null; // the spawn's answer carries it (core paused-run.cjs)
  if (assigned && assigned.review) w.review = assigned.review; // a review spawn's answer carries the reviewed tree, as task_assign's does
  const SD = require('./stand-down.cjs');
  const old = SD.supersededWorker(assigned && assigned.old_lease, w.id); // the task was held by a live worker: it stands down before this one is sent anything
  let leftover = '';
  if (old && ctx.manager && typeof ctx.manager.standDown === 'function') {
    const sd = await ctx.manager.standDown({ worker_id: old, task_id: w.taskId, kind: 'reassigned', to: w.id, to_dir: w.worktree });
    if (sd.how === 'failed' || sd.how === 'no_channel') {
      // The abandoned start is written dead, which releases the lease it was just granted: the task is open now, and the old holder may still be writing in the tree.
      fail('E_PRECONDITION', `worker ${w.id} was not started: task ${w.taskId} was held by ${old}, which could not be stood down (${SD.why(sd)}), so it may still be writing. Nothing was sent to ${w.id}, and its start is abandoned. ${SD.spawnRemedy(old, w.id, `${w.taskId} is open, with no lease (the abandoned start released it)`)}`, { worker_id: w.id, previous_holder: sd, state_stated: true });
    }
    const u = sd.shares_tree ? null : await SD.uncommitted(assigned && assigned.task, ctx.manager._worker(old) && !require('./worker-dir.cjs').isHome(ctx.manager._worker(old)) ? ctx.manager._worker(old).worktree : null); // a tree the old holder goes on writing in has no leftovers to list
    leftover = u ? SD.leftoverLine(u.dir, u.paths) : '';
    if (sd.shares_tree) leftover = SD.sharedLine(old, sd.shares_tree);
    w.previousHolder = sd; // the spawn's answer carries it
  }
  w.treeSentence = require('./tree-line.cjs').treeLine(assigned && assigned.task, w.substrate, require('./coder-tree.cjs').goesToTree(w)); // the task's tree, the spawn's first message puts it just before the hand-back rule (manager.cjs)
  if (assigned && assigned.new_lease) require('./lease-set.cjs').add(w, assigned.new_lease.id, w.taskId, assigned.task);
  w.taskSpec = assigned && assigned.task && typeof assigned.task.spec === 'string' ? assigned.task.spec : ''; // belay sends the spec itself (manager.cjs), so the orchestrator's prompt is only added instructions
  w.handbackRule = require('./handback.cjs').rule(assigned, await require('./handback.cjs').facts((id) => ctx.core.task.get({ task_id: id }), assigned, () => ctx.core.run.get({})), w.substrate); // belay ends the first message with the hand-back rule (a verdict task's carries the Review standard), as task_assign does
  try {
    const rl = await ctx.core.continuity.resumeLine({ task_id: w.taskId, first: true });
    head = rl && rl.text ? rl.text + '\n\n' : '';
    if (leftover) head += leftover + '\n\n';
  } catch (e) {
    w.lastError = { where: 'continuity.resumeLine', code: e && e.code, message: e && e.message };
  }
  // Nothing is sent on an old answer: the stand-down took seconds, so the grant this spawn made must still be the task's lease (lease-move.cjs).
  if (assigned && assigned.new_lease) { w.grantedLease = assigned.new_lease.id; w.grantedTask = w.taskId; } // w.taskId follows the lease (lost-tasks.cjs): the grant is kept apart
  await recheck(w, ctx);
  return head;
}

// A start that fails after its move for another reason (a launch error, a budget, readiness) says what is true now: the task is open with no holder (the dead row released
// its lease), the old holder was stood down, and the id is used. The error keeps its code; the message and detail gain the state and the remedy.
async function explain(w, e, ctx) {
  if (!w || !w.grantedLease || !e || (e.detail && e.detail.state_stated)) return;
  let now = 'its state could not be read';
  try { now = LM.where(await ctx.core.task.get({ task_id: w.grantedTask })); } catch { /* the words above say so */ }
  const old = w.previousHolder && w.previousHolder.worker_id;
  e.message = `${e.message}. After the move: ${now}${old ? `, and ${old} was told the task moved and stood down` : ''}, and worker ${w.id} is a dead row, so nobody works ${w.grantedTask}. Send it to a live worker with task_assign, or spawn again with a NEW worker id`;
  e.detail = { ...(e.detail || {}), state_stated: true, task_now: now, ...(old ? { previous_holder: w.previousHolder } : {}) };
}

module.exports = { taskHead, release, recheck, explain };
