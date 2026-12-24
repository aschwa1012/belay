'use strict';
// tree-holder.cjs — who is in a tree, defined once (proposed ADR 0089, pieces 2 and 4).
// A worker is IN a tree when (1) its folder is the tree or under it, or (2) it holds the tree's unreleased WORK lease.
// A work lease is a worker's lease on a task that is not a review (acceptance.verdict !== true) and whose tree, its own or
// the one it inherited with tree_of (both are the task's recorded, un-removed `worktree`), is that tree. A review lease is never a
// work lease: a reviewer reads a tree, it does not own it. One exception: a reviewer started in a home folder is in no tree by its
// folder, so while its review lease is open it counts as in the trees the review judges (reviewLeases, reviewHolders), as a reviewer
// started in the tree would be by its folder. A lease that is not released counts whether or not its expiry has
// passed: the run's manager keeps a live worker's lease alive, and a worker in a long tool call is still in the tree.
// The pure functions work on task views (task.get / task.list shapes), so the run's policy code, which only has the stamped
// core view, uses the same definition as the core's own sites, which read rows.

const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const T = require('./tree-guards.cjs');
const HF = require('./home-folder.cjs');
const W = () => require('./methods-worktree.cjs'); // lazy: methods-worktree requires this file back
const TERMINAL_WORKER = new Set(['stopped', 'dead', 'forgotten']);

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const treePath = (t) => (t && t.worktree && t.worktree.path && !t.worktree.removed_at ? t.worktree.path : null);

// The task's unreleased work lease on a tree at or under `dir` (or, with `around`, a tree `dir` is inside), as { task, lease }.
// `tasks`: task views, each with `lease` ({ holder, holder_role, id } or null when released or none).
function workLeases(tasks, dir, { around = false } = {}) {
  const { under } = W();
  const out = [];
  for (const t of tasks) {
    const p = treePath(t), l = t.lease;
    if (!p || isReview(t) || !l || !l.holder || l.holder_role !== 'worker' || t.state === 'done' || t.state === 'cancelled') continue;
    if (under(p, dir) || (around && under(dir, p))) out.push({ task: t, lease: l, holder: l.holder });
  }
  return out;
}

// Every task as the pure functions read it: the row, plus `lease` = its newest lease row when that is not released.
function taskViews(store) {
  const newest = new Map();
  for (const l of rows.currentAll(store, 'lease')) { const o = newest.get(l.task_id); if (!o || l.seq > o.seq) newest.set(l.task_id, l); }
  return rows.currentAll(store, 'task').map((t) => { const l = newest.get(t.id); return { ...t, lease: l && !l.released_at ? l : null }; });
}

const lenientLive = (w) => w.state === 'paused' || (w.pid == null ? (w.state === 'starting' || w.substrate === 'codex') : (pidAlive(w.pid) || (w.substrate === 'codex' && w.state === 'idle')));
// The work leases on a tree, read from the store. `exceptTask`: the task being granted (its own old lease is replaced by the grant).
// `strict`: the holder must also run or be parked, as a folder worker must (paused, or its pid alive): a holder whose process is gone with its row still
// `running` (a crashed run) is not in the tree (invariant 4). Without it a starting row with no pid yet and a Codex worker between turns count too.
function leaseHolders(E, dir, { exceptTask = null, around = false, strict = false } = {}) {
  return workLeases(taskViews(E.store), dir, { around }).filter((x) => x.task.id !== exceptTask)
    .map((x) => ({ ...x, worker: rows.current(E.store, 'worker', x.holder) }))
    .filter((x) => x.worker && !TERMINAL_WORKER.has(x.worker.state) && (!strict ? lenientLive(x.worker) : (x.worker.state === 'paused' || (x.worker.pid != null && pidAlive(x.worker.pid)))));
}

// The unreleased review leases of workers on a review whose reviewed task has a live tree at or under `dir` (or, with `around`, one `dir` is inside), as { task, lease, holder, tree }.
// A reviewer in a home folder is in no tree by its folder; while its review is open it is in the trees it reviews, by this lease.
function reviewLeases(tasks, dir, { around = false } = {}) {
  const { under } = W();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = [];
  for (const t of tasks) {
    const l = t.lease;
    if (!isReview(t) || !l || !l.holder || l.holder_role !== 'worker' || t.state === 'done' || t.state === 'cancelled') continue;
    const tree = (Array.isArray(t.depends_on) ? t.depends_on : []).map((id) => treePath(byId.get(id))).find((p) => p && (under(p, dir) || (around && under(dir, p))));
    if (tree) out.push({ task: t, lease: l, holder: l.holder, tree });
  }
  return out;
}

// A worker started in its own home folder: only such a reviewer is in the trees it reviews by its lease. A reviewer in any other folder is where that folder is, as it always was.
const homeWorker = (w) => !!(w && w.worktree && HF.isHome(w.worktree, w.id));

// The home-folder workers holding an open review lease on a review of a tree at or under `dir`, live as leaseHolders counts them. `exceptTask`: a review being granted (its own old lease is replaced).
function reviewHolders(E, dir, { exceptTask = null, strict = false } = {}) {
  return reviewLeases(taskViews(E.store), dir).filter((x) => x.task.id !== exceptTask)
    .map((x) => ({ ...x, worker: rows.current(E.store, 'worker', x.holder) }))
    .filter((x) => homeWorker(x.worker) && !TERMINAL_WORKER.has(x.worker.state) && (!strict ? lenientLive(x.worker) : (x.worker.state === 'paused' || (x.worker.pid != null && pidAlive(x.worker.pid)))));
}

// Workers whose folder is the tree or under it and that run or can resume there (not terminal; parked, or alive by pid).
function folderWorkers(E, dir, { except = null, liveOnly = true, homeOnly = false } = {}) {
  const hits = [];
  let liveness = null;
  let tasks = null;
  for (const w0 of rows.currentAll(E.store, 'worker')) {
    let w = w0;
    if (homeOnly && !(w.worktree && HF.isHome(w.worktree, w.id))) continue; // only the workers whose folder is a home: in a tree by the tree they last handed back
    // A worker in a home folder (home-folder.cjs) is in the tree it last handed back while it runs, as a worker launched in the tree would be (ADR 0090).
    if (w.worktree && HF.isHome(w.worktree, w.id)) { tasks = tasks || rows.currentAll(E.store, 'task'); const last = HF.lastTree(tasks, w); w = { ...w, worktree: last, ...(last ? { handed_back_in: last } : {}) }; }
    if (w.id === except || !w.worktree || TERMINAL_WORKER.has(w.state)) continue;
    if (liveOnly && !(w.state === 'paused' || (w.pid != null && pidAlive(w.pid)))) continue;
    const runLive = () => { liveness = liveness || require('./task-holds.cjs').runLiveness(E.store); return !!w.run_id && liveness(w.run_id).live; };
    const hit = T.workerInTree(w.worktree, dir, runLive);
    if (hit.match) hits.push(hit.unresolved ? { ...w, path_unresolved: true } : w);
  }
  return hits;
}

// THE definition: the first worker in `dir`, folder first, else the holder of a work lease on it, else a home-folder reviewer with an open review lease on a review of it; null when none. Every site that
// asks "may this tree be removed, merged under, pruned" asks this (worktree methods, sweep, merge targets).
function inTree(E, dir, opts = {}) {
  const f = folderWorkers(E, dir, { except: opts.except || null })[0];
  if (f) return f;
  const l = leaseHolders(E, dir, { exceptTask: opts.exceptTask || null, strict: true })[0];
  if (l && l.worker.id !== opts.except) return { ...l.worker, via: 'lease', lease_id: l.lease.id, lease_task_id: l.task.id };
  const r = reviewHolders(E, dir, { strict: true }).find((x) => x.worker.id !== opts.except); // a reviewer in a home folder, with its review open
  if (r) return { ...r.worker, via: 'review_lease', lease_id: r.lease.id, lease_task_id: r.task.id };
  // A pass-mode worker stays in the tree it was started in while it works later tasks in others. It holds no lease here, but a project hook may still write here, and the folder under a process cannot go.
  const s = rows.currentAll(E.store, 'worker').find((w) => w.id !== opts.except && homeWorker(w) && !TERMINAL_WORKER.has(w.state) && w.pid != null && pidAlive(w.pid) && ((d) => !!d && W().under(d, dir))(HF.startedIn(w)));
  return s ? { ...s, via: 'process_folder' } : null;
}

// Is `dir` a folder inside some task's recorded tree: the worker launched there is a tree worker, not a neutral-home one.
function folderIsTree(E, dir) {
  const { under } = W();
  return rows.currentAll(E.store, 'task').map(treePath).find((p) => p && under(dir, p)) || null;
}

// A worker that only reads: it holds no unreleased WORK lease and its newest lease (open or released) is on a review task. A reviewer the
// plan keeps for the re-review is in the tree by folder (folderWorkers and inTree still see it: a tree under a live session is not
// removed) but occupies nothing against a writer sent there. An OPEN review lease is skipped only when its review judges work elsewhere
// (the review's own tree, or the tree of a task it depends on, is not `dir`): a reviewer mid-review of this very tree still occupies it.
// A folder worker with no lease at all, one whose newest lease is work, or one holding an open work lease, still occupies.
function onlyReviews(E, workerId, dir = null) {
  const { under } = W();
  const judges = (t) => {
    if (!dir) return true;
    const near = (x) => { const p = treePath(x); return !!p && (under(p, dir) || under(dir, p)); };
    return near(t) || (Array.isArray(t.depends_on) ? t.depends_on : []).some((id) => near(rows.current(E.store, 'task', id)));
  };
  let newest = null;
  for (const l of rows.currentAll(E.store, 'lease')) {
    if (l.holder !== workerId) continue;
    if (!l.released_at) { const t = rows.current(E.store, 'task', l.task_id); if (!isReview(t) || judges(t)) return false; }
    if (!newest || l.seq > newest.seq) newest = l;
  }
  return !!newest && isReview(rows.current(E.store, 'task', newest.task_id));
}

// Whether worker row/view `w` is in `dir` by the one definition, read from task views (the close's sweep has no per-worker liveness to
// ask, only the ids it was told are unproven): its folder is the tree or under it; or, for a home worker, the tree it last handed back
// in; or it holds the tree's unreleased work lease. A home worker's folder is never taken for a tree.
function workerIn(views, w, dir) {
  const { under } = W();
  const home = !!(w.worktree && HF.isHome(w.worktree, w.id));
  const folder = home ? HF.lastTree(views, w) : w.worktree;
  if (folder && under(folder, dir)) return true;
  return workLeases(views, dir).some((x) => x.holder === w.id) || (home && reviewLeases(views, dir).some((x) => x.holder === w.id));
}

module.exports = { workerIn, isReview, treePath, workLeases, reviewLeases, reviewHolders, homeWorker, taskViews, leaseHolders, folderWorkers, inTree, folderIsTree, onlyReviews, TERMINAL_WORKER };
