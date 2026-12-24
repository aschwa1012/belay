'use strict';
// home-folder.cjs — pure but for startedIn. The folder a Claude Code worker is launched in when it goes to its task's tree (proposed ADR 0089 piece 1) is
// <data>/workers/<worker id>/home: belay makes it, it lies in no tree and in no indexed folder. A worker row carries only its folder,
// so "this worker's folder is a home" is read from the folder's shape: it is exactly that path for that worker. The core asks it where a
// worker's folder would otherwise be taken for the tree the worker is working in (task-holds.cjs, work-tree.cjs).
const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

const HOME_NAME = 'home';

// A worker's home folder under its own directory: `<worker dir>/home`.
const homeOf = (workerDir) => `${String(workerDir).replace(/\\/g, '/').replace(/\/+$/, '')}/${HOME_NAME}`;

// Whether `folder` is worker `id`'s home.
function isHome(folder, id) {
  if (typeof folder !== 'string' || !folder || typeof id !== 'string' || !id) return false;
  return norm(folder).endsWith(`/workers/${id.toLowerCase()}/${HOME_NAME}`);
}

// Whether `folder` has the shape of some worker's home (for a query over rows with no worker at hand).
const isAnyHome = (folder) => typeof folder === 'string' && new RegExp(`/workers/[^/]+/${HOME_NAME}$`).test(norm(folder));

// The live tree a home worker last worked, as task views record it: the tree of the task its row names when it has not handed that one back (the task it was last given, taken after any older hand-back); else the tree of the task it most
// recently handed back (`handoff.by`, newest `handoff.at`); failing that, the tree of the task its row names (`task_id`, a work task: a worker that took a task and released it with no result has handed nothing back, and was in that tree all the same); null when
// neither has a live tree. A worker launched in a tree was in it for as long as its process ran, handed back or not; a home worker is given the same standing for this tree (its
// unreleased leases are counted separately, by tree-holder.cjs). Pure: the core's rows and the run's stamped views both fit. `w`: a worker row or view ({ id, task_id }).
function lastTree(tasks, w) {
  let best = null; let named = null; let namedHanded = false;
  const live = (t) => (t && t.worktree && t.worktree.path && !t.worktree.removed_at ? t.worktree.path : null);
  for (const t of tasks || []) {
    if (t && w.task_id && t.id === w.task_id && !(t.acceptance && t.acceptance.verdict === true)) { named = live(t); namedHanded = !!(t.handoff && t.handoff.by === w.id); }
    const h = t && t.handoff;
    if (!h || h.by !== w.id || !live(t)) continue;
    const at = Number(h.at) || 0;
    if (!best || at > best.at || (at === best.at && (t.seq || 0) > best.seq)) best = { at, seq: t.seq || 0, path: live(t) };
  }
  // The row's task is the one the worker was last given (an assign writes it). If this worker has not handed it back it was taken after any older hand-back, so it is where the worker
  // last worked (it may have released it with no result); if it was handed back, the newest hand-back is the answer.
  return named && !namedHanded ? named : best ? best.path : named;
}

// The folder a home worker's process was last started in, when that was not its home: a pass-mode worker is started in its task's tree. The run manager writes it
// beside the home (home.json `cwd`) before each launch. null when there is none. Read only where a tree is about to be removed or replaced under a process.
function startedIn(w) {
  if (!w || !isHome(w.worktree, w.id)) return null;
  try { const j = JSON.parse(require('node:fs').readFileSync(`${String(w.worktree).replace(/[\\/]+$/, '')}/../home.json`, 'utf8')); return typeof j.cwd === 'string' && j.cwd ? j.cwd : null; } catch { return null; }
}

module.exports = { homeOf, isHome, isAnyHome, lastTree, startedIn, HOME_NAME };
