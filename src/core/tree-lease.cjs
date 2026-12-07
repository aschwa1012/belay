'use strict';
// tree-lease.cjs — who may take a task that has its own tree (proposed ADR 0089 piece 2; replaces ADR 0058 amendment 1's folder
// rule for a Claude Code worker). The answers, for a task WITH a recorded tree T:
//   Codex worker (or a check_only spawn that does not say 'claude-code'): the folder rule (its folder must be T), then the work-lease check
//     below (a review task is no work: the folder rule only). The occupancy check is not made: its folder is T, the case Claude Code skips it for too.
//   Claude Code worker:
//     - its folder is inside ANOTHER task's tree (it was launched into a tree, not a neutral home): refused as today. It cannot
//       work in a tree it was not launched in, and a tree worker is not sent to the work. Its folder is T: allowed by this rule.
//     - its folder is neutral (in no task's tree): allowed by this rule.
//     - a review task is no work: no lease check, the folder rule above only.
//     - a different worker holds an unreleased work lease on T (tree-holder.cjs): refused, naming the holder, the tree and what to do.
//       The task's own current lease is not a holder: a grant replaces it (the standing reassign), as before.
//     - a different worker is in T by folder and the taker's own folder is not T: refused the same way (a tree is occupied by a worker
//       whose folder it is). A taker whose folder is T is not refused by this occupancy check; while another
//       worker holds a work lease in T it is refused like anyone, by the lease check above.
//     - the same worker holding another tree's lease: allowed (one worker, two trees in turn).
const { err } = require('./errors.cjs');
const G = require('./git.cjs');
const TH = require('./tree-holder.cjs');

// A home worker whose own unreleased work lease is on this very task: the grant replaces that lease and the run stands the worker down, so it is the one being moved, not a second writer.
const holdsTask = (E, workerId, taskId) => TH.taskViews(E.store).some((t) => t.id === taskId && t.lease && t.lease.holder === workerId && t.lease.holder_role === 'worker');

// Refuses a taker while another worker holds an unreleased work lease on a task in the tree (the taker's own leases and the task's own current lease do not count).
function refuseLeased(E, task, tree, taker) {
  const held = TH.leaseHolders(E, tree.path, { exceptTask: task.id }).find((x) => x.holder !== taker.id);
  if (held) {
    throw err('E_PRECONDITION', `task ${task.id}'s tree ${tree.path} has a work lease: worker ${held.holder} holds lease ${held.lease.id} on task ${held.task.id} there, and a tree has one work lease at a time; wait until ${held.holder} releases it (or stop it), or give ${task.id} to ${held.holder}`,
      { task_id: task.id, tree: tree.path, holder: held.holder, lease_id: held.lease.id, holder_task_id: held.task.id, tree_leased: true });
  }
}

// `taker`: { id, worktree, substrate } for a real worker; for a check_only spawn { id, worktree (the spawn's folder or absent), substrate (as given or absent) }.
function assertTree(E, task, taker, { SPAWN_THERE }) {
  const W = require('./methods-worktree.cjs');
  const tree = W.active(task);
  if (!tree) return;
  if (taker.substrate !== 'claude-code') { // a Codex worker, or a check_only spawn that names no substrate: the folder rule, then the same work-lease check
    if (taker.worktree !== undefined && taker.worktree !== null) W.assertTaskTree(task, taker.worktree, taker.what, SPAWN_THERE);
    if (!TH.isReview(task)) refuseLeased(E, task, tree, taker); // belay commits a Codex task's tree as a whole: another writer's files would land in its commit
    return;
  }
  const home = taker.worktree ? G.fwd(taker.worktree) : null;
  const inTree = home ? TH.folderIsTree(E, home) : null;
  if (inTree && !G.samePath(home, tree.path)) W.assertTaskTree(task, home, taker.what, SPAWN_THERE); // launched in another tree: today's refusal
  if (TH.isReview(task)) return;
  const own = !!(home && G.samePath(home, tree.path));
  refuseLeased(E, task, tree, taker);
  if (!own) {
    const reading = TH.reviewHolders(E, tree.path).find((x) => x.holder !== taker.id); // a reviewer in a home folder is in no tree by its folder, but while its review of this tree is open it is where a folder reviewer was
    if (reading) {
      throw err('E_PRECONDITION', `task ${task.id}'s tree ${tree.path} is under review: worker ${reading.holder} (${reading.worker.state}) holds review ${reading.task.id} of the work there, so it is occupied; wait until that review is handed back, or stop ${reading.holder}, then assign ${task.id}`,
        { task_id: task.id, tree: tree.path, holder: reading.holder, review_task_id: reading.task.id, tree_occupied: true });
    }
    const there = TH.folderWorkers(E, tree.path, { except: taker.id }).find((w) => !TH.onlyReviews(E, w.id, tree.path) && !(w.handed_back_in && holdsTask(E, w.id, task.id))); // a reviewer kept for the re-review only reads: it does not occupy
    if (there) {
      throw err('E_PRECONDITION', `task ${task.id}'s tree ${tree.path} is ${there.handed_back_in ? `where worker ${there.id} (${there.state}, in a home folder) last handed work back and still runs` : `worker ${there.id}'s folder (${there.state})`}, so it is occupied; stop ${there.id} or wait until it ends, then assign ${task.id}`,
        { task_id: task.id, tree: tree.path, holder: there.id, tree_occupied: true });
    }
  }
}

module.exports = { assertTree };
