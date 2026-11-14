'use strict';
// review-cover.cjs — which tasks a review of a work vouches for, so that "a worker never judges its own work" covers the work AND
// everything written to repair it (ADR 0058 decision 2, proposed amendment). ONE predicate, over plain task rows, used by
// task.assign, the verdict check at evaluate (one check for every task a multi-task review covers), and the run manager's
// refuse-before-revive pre-check (which passes the rows `task.list` returns).
//
// A holding review of X vouches for what integrate merges for X (integration-policy.cjs targetsOf): X, every fix of it
// (the `repairs` chain, fix of fix and the plan's conflict and checks fixes included), and any other task worked in X's own branch
// (a conflict fix made with tree_of). A follow-up worked in the work's tree is NOT part of X's unit: it has its own review and its own
// merge (targetsOf), so the writer of a follow-up may review X. The converse is the other way round: the follow-up's merge carries every
// commit on the branch (targetsOf), so a review of a follow-up vouches for every other non-review task on its repository and branch, the
// work's own chain, a sharer, a hand fix and a cancelled task included. Whoever wrote any of it is refused the follow-up's review.
// A review task never counts as written work, so the reviewer that refuted X may re-review it.

const MAX_HOPS = 100;
const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// -> Map(task id -> the reviewed task id whose unit holds it), for the reviewed ids `ids` (each maps to itself).
function unitOf(tasks, ids) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const rootOf = (t) => { let c = t; for (let i = 0; i < MAX_HOPS && c && c.repairs && byId.get(c.repairs); i++) c = byId.get(c.repairs); return c ? c.id : t.id; };
  const followUpOf = (t) => { let c = t; for (let i = 0; i < MAX_HOPS && c; i++) { if (c.follows_up) return c.id; c = c.repairs ? byId.get(c.repairs) : null; } return null; };
  const keyOf = (t) => (t.worktree && t.worktree.branch ? `${norm(t.worktree.repo)}\0${t.worktree.branch}` : null);
  const out = new Map();
  for (const id of ids) {
    const members = new Set([id]);
    const fu = byId.has(id) ? followUpOf(byId.get(id)) : null;
    for (let grew = true; grew;) {
      grew = false;
      const roots = new Set([...members].map((m) => (byId.has(m) ? rootOf(byId.get(m)) : m)));
      const keys = new Set([...members].map((m) => (byId.has(m) ? keyOf(byId.get(m)) : null)).filter(Boolean));
      for (const t of tasks) {
        if (members.has(t.id) || isReview(t)) continue;
        const inChain = roots.has(rootOf(t));
        // A follow-up's merge carries every commit on its branch, so for a follow-up EVERY other task on the branch counts, cancelled ones and
        // the work's own chain included; for any other work only a task that is not itself a follow-up does.
        const sharesTree = keys.has(keyOf(t)) && (fu ? true : followUpOf(t) === null);
        if (inChain || sharesTree) { members.add(t.id); grew = true; }
      }
    }
    for (const m of members) if (!out.has(m)) out.set(m, id);
  }
  return out;
}

// The first lease `workerId` ever held on a reviewed task or on a task of its unit, as { task_id, id, reviewed_task_id }, or null.
// The reviewed tasks themselves are looked at first, so a worker that built the work itself is named for the work.
function heldOnUnit(store, workerId, ids) {
  const { heldLeaseOn } = require('./verdict.cjs');
  const direct = heldLeaseOn(store, workerId, ids);
  if (direct) return { ...direct, reviewed_task_id: direct.task_id };
  const unit = unitOf(require('./rows.cjs').currentAll(store, 'task'), ids);
  const own = heldLeaseOn(store, workerId, [...unit.keys()].filter((k) => !ids.includes(k)));
  return own ? { ...own, reviewed_task_id: unit.get(own.task_id) } : null;
}

module.exports = { unitOf, heldOnUnit };
