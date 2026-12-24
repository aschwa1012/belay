'use strict';
// work-lease-tree.cjs — a work lease notices a write outside its task's tree (proposed ADR 0092). The grant snapshots the
// run's other live task trees (every tree that is not the task's own, its own or through tree_of), kept on the lease row's
// `tree.foreign`; the hand-back snapshots them again and records in the hand-back (`handoff.foreign_writes`) each tree that
// changed in between, with its task and the changed paths. Detection only: nothing is refused, no check fails, nothing throws.
// Attribution is not claimed: a tree whose own task had a work-lease holder during the window may have been written by that
// holder, and the fact says so (`own_holder`, `holders`). Review-tree.cjs does the snapshots and the comparison.

const rows = require('./rows.cjs');
const RT = require('./review-tree.cjs');

const TREES_MAX = 8; // foreign trees snapshotted per lease; past it the fact says `capped`
const SHOWN_MAX = 5; // changed paths named per tree in the hand-back
const norm = (p) => (typeof p === 'string' && p ? p.replace(/[\\]/g, '/').replace(/\/+$/, '').toLowerCase() : null);
const home = (w) => !!(w && w.worktree && require('./home-folder.cjs').isHome(w.worktree, w.id));

// The run's live task trees other than the task's own: `{ trees: [{ worktree, task_id, task_ids }], capped, total }`. The tree the worker's process was
// started in comes first, also when its own task is over: a command or a project hook that acts on "the current folder" writes there.
function targetsOf(store, task, worker) {
  const start = norm(require('./home-folder.cjs').startedIn(worker));
  const startIn = (k) => !!start && !!k && (start === k || start.startsWith(`${k}/`));
  const own = new Set();
  const mine = RT.reviewedTree(store, { depends_on: [task.id] });
  if (mine && mine.worktree) own.add(norm(mine.worktree));
  if (worker && worker.worktree && !home(worker)) own.add(norm(worker.worktree));
  const byTree = new Map();
  for (const t of rows.currentAll(store, 'task')) {
    if (t.id === task.id || t.run_id !== task.run_id) continue;
    if ((t.state === 'done' || t.state === 'cancelled') && !(t.worktree && !t.worktree.removed_at && startIn(norm(t.worktree.path)))) continue;
    const r = RT.reviewedTree(store, { depends_on: [t.id] });
    const k = r && r.worktree ? norm(r.worktree) : null;
    if (!k || own.has(k)) continue;
    if (byTree.has(k)) byTree.get(k).task_ids.push(t.id); else byTree.set(k, { worktree: r.worktree, task_id: t.id, task_ids: [t.id] });
  }
  const all = [...byTree.values()].sort((a, b) => Number(startIn(norm(b.worktree))) - Number(startIn(norm(a.worktree)))); // the cap below never drops the start tree
  return { trees: all.slice(0, TREES_MAX), capped: all.length > TREES_MAX, total: all.length };
}

// assign, after its transaction: snapshot the foreign trees and attach them to the lease (`tree.foreign`) if it is still the
// task's, unreleased and held by the same worker. Never changes the answer and never throws.
async function afterGrant(E, caller, out) {
  try {
    const lease = out && out.new_lease, task = out && out.task;
    if (!lease || !task || lease.holder_role !== 'worker' || RT.isReview(task)) return out;
    const target = E.store.tx(() => targetsOf(E.store, task, rows.current(E.store, 'worker', lease.holder))); // reads only, in a transaction of their own: the git reads below run outside it
    if (!target.trees.length) return out;
    const snaps = await Promise.all(target.trees.map(async (o) => ({ task_id: o.task_id, task_ids: o.task_ids, ...(await RT.snapshot(o.worktree)) })));
    const t = Date.now();
    const kept = E.store.tx(() => {
      const cur = rows.currentLeaseForTask(E.store, lease.task_id);
      if (!cur || cur.id !== lease.id || cur.released_at != null || cur.holder !== lease.holder || cur.holder_role !== 'worker' || cur.tree) return null;
      const late = RT.lateBy(E, cur);
      return rows.append(E.store, 'lease', { ...cur, tree: { foreign: { trees: snaps, capped: target.capped, total: target.total, ...(late.length ? { baseline_late_by: late } : {}) } } }, E.writtenBy(caller), t);
    });
    if (kept) E.noteWrite();
  } catch { /* detection is best effort: the grant stands */ }
  return out;
}

// release: the hand-back snapshots of the trees the grant snapshotted, or null.
async function releaseSnapshot(E, args) {
  try {
    if (args.result === undefined || !args.lease_id) return null;
    const l = rows.current(E.store, 'lease', args.lease_id);
    const f = l && l.tree && l.tree.foreign;
    if (!f || !Array.isArray(f.trees)) return null;
    return await Promise.all(f.trees.map(async (o) => ({ worktree: o.worktree, ...(await RT.snapshot(o.worktree)) })));
  } catch { return null; }
}

// The workers that held a work lease on `taskId` at any point of [from, to], other than `self`.
function holdersIn(store, taskId, self, from, to) {
  const latest = new Map();
  for (const l of store.p("SELECT id, holder, holder_role, granted_at, released_at, seq FROM lease WHERE task_id = ?").all(taskId)) { const p = latest.get(l.id); if (!p || l.seq > p.seq) latest.set(l.id, l); }
  return [...new Set([...latest.values()].filter((l) => l.holder_role === 'worker' && l.holder !== self && Number(l.granted_at) <= to && (l.released_at == null || Number(l.released_at) >= from)).map((l) => l.holder))];
}

// release, inside its transaction: `{ foreign_writes }` for the hand-back, or {} for a lease that snapshotted nothing.
function handBack(store, lease, now, at) {
  try {
    const f = lease && lease.tree && lease.tree.foreign;
    if (!f || !Array.isArray(f.trees)) return {};
    const changed = [], unreadable = [];
    f.trees.forEach((g, i) => {
      const n = Array.isArray(now) ? now.find((x) => x.worktree === g.worktree) : null;
      const c = n ? RT.compare(g, n) : { changed: null };
      if (c.changed === null) { unreadable.push(g.task_id); return; }
      if (!c.changed) return;
      const holders = [].concat(...(g.task_ids || [g.task_id]).map((id) => holdersIn(store, id, lease.holder, Number(lease.granted_at), at)));
      const uniq = [...new Set(holders)];
      changed.push({ task_id: g.task_id, ...(g.task_ids && g.task_ids.length > 1 ? { task_ids: g.task_ids } : {}), worktree: g.worktree, head_moved: c.head_moved === true, changed_count: c.changed_count, changed_paths: c.changed_paths.slice(0, SHOWN_MAX),
        own_holder: uniq.length > 0, holders: uniq.slice(0, 3),
        note: uniq.length ? `another worker (${uniq.slice(0, 3).join(', ')}) held a work lease on this tree's task during the window, so the write may be theirs` : "no work lease on this tree's task was held by another worker during the window" });
    });
    return { foreign_writes: { checked: f.trees.length, changed, ...(unreadable.length ? { unreadable } : {}), ...(f.capped ? { capped: true, total: f.total, note: `only ${f.trees.length} of ${f.total} other trees were checked` } : {}), ...(f.baseline_late_by ? { baseline_late_by: f.baseline_late_by } : {}) } };
  } catch { return {}; }
}

module.exports = { afterGrant, releaseSnapshot, handBack, targetsOf, TREES_MAX };
