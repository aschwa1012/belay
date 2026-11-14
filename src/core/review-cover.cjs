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

// The repository and branch a task is worked on: the key two tasks share when their commits land in one tree. null when it has no belay tree.
const keyOf = (t) => (t.worktree && t.worktree.branch ? `${norm(t.worktree.repo)}\0${t.worktree.branch}` : null);

// -> Map(task id -> the reviewed task id whose unit holds it), for the reviewed ids `ids` (each maps to itself).
function unitOf(tasks, ids) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const rootOf = (t) => { let c = t; for (let i = 0; i < MAX_HOPS && c && c.repairs && byId.get(c.repairs); i++) c = byId.get(c.repairs); return c ? c.id : t.id; };
  const followUpOf = (t) => { let c = t; for (let i = 0; i < MAX_HOPS && c; i++) { if (c.follows_up) return c.id; c = c.repairs ? byId.get(c.repairs) : null; } return null; };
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
// A reviewer that WRITES in the tree it reviews is an author of what is in that tree (ADR 0058 amendment, proposed): every review hand-back of
// `workerId` that recorded the tree changed (`handoff.tree.changed`, review-tree.cjs), as { review_id, lease_id, reviewed: Set(task ids), keys: Set(branch key),
// unread }. A hand-back whose snapshot could not be read whole (`changed: null`, whatever the reason: the snapshot failed, the grant snapshot was never
// attached, the hand-back snapshot is missing) counts too, and says so (`unread`): a write that cannot be ruled out is not ruled out, when a reviewed task is
// on a belay branch (the only work integrate merges; work with no branch of its own cannot carry a write to a merged head).
// `tasks` are plain task rows; `history` are older versions of review rows (a hand-back overwritten by a later one is still evidence).
function treeWrites(tasks, workerId, history = []) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set();
  const out = [];
  for (const t of [...history, ...tasks]) {
    const h = t.handoff && typeof t.handoff === 'object' ? t.handoff : null;
    if (!isReview(t) || !h || h.by !== workerId || !h.tree || typeof h.tree !== 'object') continue;
    const changed = h.tree.changed === true;
    const unread = h.tree.changed === null; // the key is the reviewed task's branch, so the hand-back need not have kept its worktree
    if (!changed && !unread) continue;
    const mark = `${t.id}\0${h.lease_id}`;
    if (seen.has(mark)) continue;
    seen.add(mark);
    const reviewed = new Set(Array.isArray(t.depends_on) ? t.depends_on : []);
    const keys = new Set([...reviewed].map((d) => (byId.has(d) ? keyOf(byId.get(d)) : null)).filter(Boolean));
    if (unread && !keys.size) continue; // an unreadable snapshot only matters for work on a belay branch, the only thing integrate merges
    out.push({ review_id: t.id, lease_id: h.lease_id, reviewed, keys, unread: !changed });
  }
  return out;
}

// Every version of the review rows `workerId` handed back, as plain rows: what treeWrites reads beside the current rows.
function reviewHistory(store, workerId) {
  const parse = (s) => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };
  const found = store.p("SELECT id, depends_on, acceptance, handoff FROM task WHERE json_extract(handoff, '$.by') = ? AND json_extract(acceptance, '$.verdict') = 1").all(workerId);
  return found.map((r) => ({ id: r.id, depends_on: parse(r.depends_on) || [], acceptance: parse(r.acceptance), handoff: parse(r.handoff) }));
}

// The first lease `workerId` ever held on a reviewed task or on a task of its unit, or a review hand-back it made with the reviewed tree changed
// that covers the same repository and branch, as { task_id, id, reviewed_task_id, tree? }, or null. For a tree write `task_id` is the review it wrote
// during, `id` that review's lease, and `tree` is 'changed' or 'unread'. The reviewed tasks themselves are looked at first, so a worker that built the
// work itself is named for the work.
// `except` is the review whose own hand-back is being judged: it judges what the builder handed in, so its own flag does not refuse it (it
// stays on the verdict as `tree_changed`); it refuses every other review of that tree by the same worker.
function heldOnUnit(store, workerId, ids, except = null) {
  const { heldLeaseOn } = require('./verdict.cjs');
  const direct = heldLeaseOn(store, workerId, ids);
  if (direct) return { ...direct, reviewed_task_id: direct.task_id };
  const tasks = require('./rows.cjs').currentAll(store, 'task');
  const unit = unitOf(tasks, ids);
  const own = heldLeaseOn(store, workerId, [...unit.keys()].filter((k) => !ids.includes(k)));
  if (own) return { ...own, reviewed_task_id: unit.get(own.task_id) };
  return treeAuthored(tasks, workerId, ids, unit, reviewHistory(store, workerId), except);
}

// The tree half of the rule over plain rows, for the run manager's refuse-before-revive pre-check (which reads the rows task.list returns and
// so sees only each review's newest hand-back; the core's own check also reads the older ones). -> { task_id, id, reviewed_task_id, tree } or null.
function treeAuthored(tasks, workerId, ids, unit = unitOf(tasks, ids), history = [], except = null) {
  const writes = treeWrites(tasks, workerId, history).filter((w) => w.review_id !== except);
  if (!writes.length) return null;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const m of new Set([...ids, ...unit.keys()])) {
    const k = byId.has(m) ? keyOf(byId.get(m)) : null;
    const w = writes.find((x) => x.reviewed.has(m) || (k && x.keys.has(k)));
    if (w) return { task_id: w.review_id, id: w.lease_id, reviewed_task_id: unit.get(m) || m, tree: w.unread ? 'unread' : 'changed' };
  }
  return null;
}

// The refusal text for a `heldOnUnit` hit that is a tree write; `by` is the worker.
const treeWhy = (own, by) => `worker ${by} wrote in the tree of ${own.reviewed_task_id} during review ${own.task_id} (its hand-back recorded the tree ${own.tree === 'unread' ? 'as unreadable, so a write cannot be ruled out' : 'changed'}), so it is an author of the work on that branch`;

module.exports = { unitOf, heldOnUnit, treeAuthored, treeWhy, keyOf };
