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
// work's own chain, a sharer, a hand fix and a cancelled task included. Whoever wrote any of it is refused the follow-up's review. A follow-up that was cancelled leaves its
// commits on the branch, and the next merge there (a fix's, a sharer's, a later follow-up's) carries them: the unit of every review on the branch but the work's own counts the
// cancelled follow-up and its fixes, so their writer is refused it.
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
    // A merge carries every commit on its branch: the commits a CANCELLED follow-up (or a fix of it) left there ride the next merge of ANY task on the branch (a fix, a sharer, a later
    // follow-up), so they are that task's unit as any cancelled sharer's are. Only the work the follow-up follows is left out of it: its merge was made before the follow-up existed.
    const cancelledFollowUp = (t) => { const f = followUpOf(t); const r = f !== null ? byId.get(f) : null; return !!r && r.state === 'cancelled' && !(r.follows_up && r.follows_up.root === id); };
    for (let grew = true; grew;) {
      grew = false;
      const roots = new Set([...members].map((m) => (byId.has(m) ? rootOf(byId.get(m)) : m)));
      const keys = new Set([...members].map((m) => (byId.has(m) ? keyOf(byId.get(m)) : null)).filter(Boolean));
      for (const t of tasks) {
        if (members.has(t.id) || isReview(t)) continue;
        const inChain = roots.has(rootOf(t));
        // A follow-up's merge carries every commit on its branch, so for a follow-up EVERY other task on the branch counts, cancelled ones and
        // the work's own chain included; for any other work only a task that is not itself a follow-up does.
        const sharesTree = keys.has(keyOf(t)) && (fu ? true : followUpOf(t) === null || cancelledFollowUp(t));
        if (inChain || sharesTree) { members.add(t.id); grew = true; }
      }
    }
    for (const m of members) if (!out.has(m)) out.set(m, id);
  }
  return out;
}

// A reviewer is an author of the work on a branch when content it wrote is, or cannot be ruled out to be, in a head that is judged (ADR 0058 amendment 5).
// `handoff.tree` is the review's comparison of its tree between the grant and the hand-back (review-tree.cjs), with its own fact `author` beside `changed`
// (which stays the flag it was: the tree differed while the reviewer judged):
//   'none'    every path that changed is back to its committed state, working file and index, and HEAD did not move: nothing of the reviewer's can be in a head.
//             Not an author.
//   'head'    HEAD moved while the review lease was held (the reviewer committed). Author.
//   'left'    paths still differ from the committed state in the working file or the index (`left`: path, the working file's blob id and the index entry). Author,
//             always: whether a path holds the original again later does not show the reviewer's text is gone (it can sit in the index, in another path or in a
//             later commit). review-left.cjs only names the commit that took a left path (`left_settled.took`), so the refusal can say which.
//   'unread'  the snapshot, the baseline or the left content could not be read, or more was left than is kept. Author.
// A hand-back with no `author` (written before the fact existed) keeps the old rule: `changed` true is an author, `changed` null one when the reviewed task is
// on a belay branch. Anything this function cannot read is an author too.
// -> one state per tree comparison: null (not an author) or { kind, bare, path?, commit? }.
function stateOf(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.author === undefined) return t.changed === true ? { kind: 'changed' } : t.changed === null ? { kind: 'unread', bare: true } : null;
  if (t.author === 'none') return null;
  if (t.author === 'head') return { kind: 'head' };
  if (t.author === 'left') {
    const s = t.left_settled, c = s && Array.isArray(s.took) ? s.took[0] : null; // a commit named only improves the refusal's words; left is an author either way
    if (c) return { kind: 'took', path: String(c.path), commit: String(c.commit) };
    return { kind: 'left', path: Array.isArray(t.left) && t.left[0] ? String(t.left[0].path) : null };
  }
  return { kind: 'unread', bare: t.changed === null, ...(t.unread_cause ? { cause: t.unread_cause } : {}) };
}
const RANK = { head: 0, took: 1, left: 2, changed: 3, unread: 4 };

// The state of a hand-back's tree: a review over several trees keeps one comparison per tree in `trees`, and the worker is an author when any of them says so.
function stateOfTree(tree) {
  const each = Array.isArray(tree.trees) && tree.trees.length ? tree.trees : [tree];
  return each.map(stateOf).filter(Boolean).sort((x, y) => RANK[x.kind] - RANK[y.kind])[0] || null;
}

// `workerId`'s review hand-backs that make it an author, as { review_id, lease_id, reviewed: Set(task ids), keys: Set(branch key), why }. `tasks` are plain task
// rows; `history` are older versions of review rows, oldest first (a hand-back overwritten by a later one is still evidence; of two versions of one hand-back,
// the later wins, since it may carry the settlement).
function treeWrites(tasks, workerId, history = []) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const latest = new Map();
  for (const t of [...history, ...tasks]) {
    const h = t.handoff && typeof t.handoff === 'object' ? t.handoff : null;
    if (!isReview(t) || !h || h.by !== workerId || !h.tree || typeof h.tree !== 'object') continue;
    latest.set(`${t.id}\0${h.lease_id}`, t);
  }
  const out = [];
  for (const t of latest.values()) {
    const h = t.handoff;
    const why = stateOfTree(h.tree);
    if (!why) continue;
    const reviewed = new Set(Array.isArray(t.depends_on) ? t.depends_on : []);
    const keys = new Set([...reviewed].map((d) => (byId.has(d) ? keyOf(byId.get(d)) : null)).filter(Boolean));
    if (why.bare && !keys.size) continue; // an unreadable snapshot only matters for work on a belay branch, the only thing integrate merges
    out.push({ review_id: t.id, lease_id: h.lease_id, reviewed, keys, why });
  }
  return out;
}

// Every version of the review rows `workerId` handed back, as plain rows, oldest first: what treeWrites reads beside the current rows.
function reviewHistory(store, workerId) {
  const parse = (s) => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };
  const found = store.p("SELECT id, depends_on, acceptance, handoff FROM task WHERE json_extract(handoff, '$.by') = ? AND json_extract(acceptance, '$.verdict') = 1 ORDER BY seq").all(workerId);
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
    if (w) return { task_id: w.review_id, id: w.lease_id, reviewed_task_id: unit.get(m) || m, tree: w.why.kind, ...(w.why.cause ? { cause: w.why.cause } : {}), ...(w.why.path ? { path: w.why.path } : {}), ...(w.why.commit ? { commit: w.why.commit } : {}) };
  }
  return null;
}

// The refusal text for a `heldOnUnit` hit that is a tree write; `by` is the worker. It says the true reason (committed, left a path a commit took, left a path
// no commit is known to have taken, could not be read).
const clip = (p) => (String(p).length > 80 ? `${String(p).slice(0, 77)}...` : String(p));
// The cause of an unreadable hand-back (`tree.unread_cause`, written by review-tree.cjs classify and authorship), in words: '; the cause: ...' or ''.
function causeText(c) {
  if (!c || typeof c !== 'object') return '';
  const p = c.path ? clip(c.path) : null;
  const words = {
    stash: c.unreadable ? 'the stash could not be read' : 'the stash moved while it held the review',
    flagged: `the tracked path ${p || 'a path'} is flagged assume-unchanged or skip-worktree`,
    flags_unread: 'the flags on tracked paths could not be read',
    too_many: 'more than 100 paths changed, more than belay keeps',
    many_left: 'more than 20 paths differ from the committed state',
    deadline: 'the snapshot deadline ran out before everything was read',
    unreadable: `the file ${p || 'a file'} could not be read`,
    no_content: 'an older lease kept no content of the tree',
    baseline_late: 'the grant snapshot was taken after the worker had already acted',
    snapshot: `the tree could not be snapshotted${c.detail ? ` (${String(c.detail).slice(0, 120)})` : ''}`,
  }[c.kind];
  return words ? `; the cause: ${words}` : '';
}
function treeWhy(own, by) {
  const head = `worker ${by}`, at = `the tree of ${own.reviewed_task_id} during review ${own.task_id}`, end = 'so it is an author of the work on that branch';
  if (own.tree === 'head') return `${head} committed on the branch of ${own.reviewed_task_id} during review ${own.task_id} (HEAD moved while it judged), ${end}`;
  if (own.tree === 'took') return `${head} left ${clip(own.path)} in ${at}, and commit ${String(own.commit).slice(0, 12)} took it, ${end}`;
  if (own.tree === 'left') return `${head} left ${own.path ? clip(own.path) : 'a path'} in ${at}, and no commit is known to have taken it, but it can sit in the tree, the index or a later commit, ${end}`;
  return `${head} wrote in ${at} (its hand-back recorded the tree ${own.tree === 'unread' ? `as unreadable, so a write cannot be ruled out${causeText(own.cause)}` : 'changed'}), ${end}`;
}

module.exports = { unitOf, heldOnUnit, treeAuthored, treeWhy, keyOf, stateOfTree, stateOf, RANK, isReview };
