'use strict';
// methods-task-batch.cjs — task.create with trees and the batch form (ADR 0062). The order is a fact: every check that needs no
// git runs first (a dry run of the real writes, rolled back), then each new task's id is locked, then the trees are made, then one
// store transaction re-checks everything and appends every row. Any throw after the first tree removes every tree this call made,
// newest first, and returns the original error with the removal receipts. No git runs inside a transaction.

const fs = require('node:fs');
const path = require('node:path');
const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const G = require('./git.cjs');
const H = require('./git-hooks.cjs');
const W = require('./methods-worktree.cjs');

const MAX_ITEMS = 10;
// No fixed count of trees: each is a checkout and the call must fit the adapter's tool timeout, so the deadline below decides how many
// this call makes. The items it has no time for are written without a tree (one checkout took about 1 s on a small repository).
const MARGIN_MS = 5000; // the least a further tree is assumed to need before its add is started
const TOOL_BUDGET_MS = 120000 - 10000; // the adapter's default MCP tool timeout less 10 s
const FIELDS = ['spec', 'acceptance', 'files_owned', 'depends_on', 'repairs', 'base', 'tree_of', 'id', 'worktree', 'budget_usd', 'policy', 'memory_queries'];

// A test seam, honoured only when BELAY_TEST_SEAMS=1: afterTree is awaited after each tree is made (index, record), before the next
// tree and before the transaction; now is the clock; budgetMs replaces the call's time budget.
const seam = { afterTree: null, now: null, budgetMs: null };
const seamOn = () => process.env.BELAY_TEST_SEAMS === '1';
const clock = () => (seamOn() && seam.now ? seam.now() : Date.now());

// The time this call may spend: what the core client waits, and the adapter's tool timeout less 10 s (MCP_TOOL_TIMEOUT when the owner sees it).
function budget() {
  if (seamOn() && seam.budgetMs != null) return seam.budgetMs;
  const t = parseInt(process.env.MCP_TOOL_TIMEOUT, 10);
  return Math.min(require('./call-limits.cjs').writeTimeoutFor('task.create', { worktree: true }), Number.isInteger(t) && t > 10000 ? t - 10000 : TOOL_BUDGET_MS);
}

const DRY = Object.freeze({ dry: true }); // thrown inside the dry run's transaction so it rolls back

// One task's fields: null is absent, except for `policy`, where null says that the task has no plan (policy-plan.cjs forCreate).
const fieldsOf = (t) => ({ ...W.present(t), ...(t.policy === null ? { policy: null } : {}) });

function items(args, ctx = null) {
  const given = args;
  args = W.present(args);
  const isAmend = (a) => a.amend !== undefined && a.amend !== false;
  let list;
  if (args.tasks !== undefined) {
    if (!Array.isArray(args.tasks) || !args.tasks.length || args.tasks.length > MAX_ITEMS) throw err('E_ARGS', `task.create tasks must be an array of 1 to ${MAX_ITEMS} tasks`, { max: MAX_ITEMS });
    const mixed = Object.keys(args).filter((k) => k !== 'tasks' && !(k === 'amend' && args.amend === false));
    if (mixed.length) throw err('E_ARGS', `task.create takes tasks or one task's fields, not both: ${mixed.join(', ')} beside tasks`, { fields: mixed });
    list = args.tasks.map((t) => {
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw err('E_ARGS', 'task.create tasks: each item is an object of task fields');
      return fieldsOf(t);
    });
  } else list = [fieldsOf(given)];
  const taken = new Set(); // the ids this call derived, so two items of one work do not choose one name
  let out;
  try {
  out = list.map((a, i) => {
    if (isAmend(a)) throw err('E_ARGS', `task.create amend revises one existing task and cannot be a batch item or beside worktree${args.tasks ? ` (item ${i})` : ''}`);
    const extra = Object.keys(a).filter((k) => !FIELDS.includes(k) && k !== 'amend');
    if (args.tasks && extra.length) throw err('E_ARGS', `task.create tasks item ${i}: ${extra.join(', ')} is not one of a task's fields`, { item: i, fields: extra });
    const w = a.worktree;
    if (w !== undefined && w !== false && w !== true && (typeof w !== 'string' || !w.trim())) throw err('E_ARGS', 'task.create worktree must be true (a tree from HEAD) or a ref to cut it from', { field: 'worktree' });
    if (w && a.tree_of != null) throw err('E_ARGS', 'task.create worktree and tree_of together: a task has one tree');
    const made = a.id === undefined && ctx ? require('./task-id.cjs').derive(ctx.E, ctx.caller, a, ctx.own, taken, ctx.reserve !== false) : null;
    const id = a.id === undefined ? (made || rows.newId()) : a.id;
    if (typeof id !== 'string' || !id) throw err('E_ARGS', 'task.create id must be a non-empty string');
    if (w) W.pathName(id, 'id');
    const { worktree, amend, ...rest } = a;
    return { id, args: rest, tree: w ? (w === true ? 'HEAD' : w.trim()) : null, ...(made ? { derived: true } : {}), given: a.id !== undefined };
  });
  } catch (e) { if (!ctx || ctx.reserve !== false) require('./task-id.cjs').release(taken); throw e; } // ids chosen before an item was refused are not held (a preview held none and must not release a hold of another call)
  out.taken = taken;
  return out;
}

function planned(top, it) {
  return { repo: top, path: G.fwd(path.join(path.dirname(top), `${path.basename(top)}.worktrees`, it.id)), branch: `belay/${it.id}`, base_ref: it.tree, base_sha: null, junctions: [], junctions_skipped: [], created_at: Date.now(), removed_at: null };
}

// Every item's checks and append, in order, so a later item sees the earlier ones as rows. Call it inside a transaction.
function writeAll(E, caller, list, trees, runTop, own = {}) {
  const N = require('./methods-task-new.cjs');
  if (own.follows_up && list.length !== 1) throw err('E_INTERNAL', 'a follow-up is one task; it cannot be written inside a batch', { items: list.length });
  return list.map((it, i) => N.one(E, caller, { ...it.args, id: it.id }, { ...(own.follows_up ? { follows_up: own.follows_up } : {}), ...(trees[i] ? { worktree: trees[i] } : {}) }, runTop)); // own.follows_up: a follow-up with its own tree (ADR 0064)
}

// The git-only checks for one item, with nothing made: its base commit, branch and path.
async function checkTree(top, it) {
  const baseSha = await G.commitOf(top, it.tree);
  const branch = await G.validBranch(top, `belay/${it.id}`);
  if (await G.branchExists(top, branch)) throw err('E_EXISTS', `branch ${branch} already exists; an earlier call may have left it, so name another task id or remove it`, { branch, task_id: it.id });
  const wtPath = planned(top, it).path;
  if (fs.existsSync(wtPath) && fs.readdirSync(wtPath).length) throw err('E_EXISTS', `${wtPath} exists and is not empty`, { path: wtPath, task_id: it.id });
  return { baseSha, branch, wtPath };
}

// The steps of task.worktreeCreate up to and including node_modules, for a new task's tree. `made` gets the record as soon as the add
// succeeds, so a failure after it still has the tree to remove. `roomMs`: the time left for the copy of node_modules.
async function makeTree(E, caller, top, it, checked, made, undone, roomMs) {
  const { baseSha, branch, wtPath } = checked;
  await H.mustAdd(top, ['worktree', 'add', '-b', branch, '--', wtPath, baseSha], `the worktree for task ${it.id} could not be added`, async () => {
    const r = await W.undoAdd(top, { path: wtPath, branch }, baseSha);
    undone.push({ task_id: it.id, path: wtPath, branch, ...r });
    return r;
  });
  const rec = { repo: top, path: wtPath, branch, base_ref: it.tree, base_sha: baseSha, junctions: [], junctions_skipped: [], created_at: Date.now(), created_by: E.writtenBy(caller), removed_at: null };
  const lp = await require('./long-paths.cjs').noteFor(top, baseSha, wtPath); if (lp) rec.long_paths = lp;
  made.push({ task_id: it.id, top, rec });
  await W.fillTree(top, wtPath, W.junctionList(undefined), rec, { roomMs });
  const cf = await require('./claude-files.cjs').copyInto(top, wtPath); if (cf) rec.claude_files = cf;
  return rec;
}

// An item's tree may be left to the plan's build step only when that step will make it: its own plan spawns its builder (a named worker's build cuts no
// tree), it repairs nothing (the plan builds no repair) and no item of the call takes its tree (tree_of). Every other item's tree is made in the call.
function deferrable(row, it, list) {
  return it.tree === 'HEAD' && !row.repairs && !!(row.policy && row.policy.build && row.policy.build.spawn) && !list.some((o) => o !== it && o.args.tree_of === it.id);
}

// The answer's word for an item whose tree this call had no time for. M counts the items of this call that asked for a tree.
function deferredNotice(row, madeCount, askedCount) {
  return `no tree was made for ${row.id} in this call (${madeCount} of the ${askedCount} trees asked for fit its time); belay makes belay/${row.id}'s tree when its build starts, cut from the repository's head as it is then (the run's integration branch when the task depends on merged work, the branch of its one finished dependency when neither plan merges)`;
}

// Removes what this call made, newest first. Never throws; the receipts name what is left.
async function removeMade(made, undone) {
  const receipts = [...undone];
  for (const m of [...made].reverse()) {
    let r;
    try { r = await W.rollback(m.top, m.rec); } catch (e) { r = { junctions: [], worktree_removed: false, branch_deleted: false, path_gone: !fs.existsSync(m.rec.path), error: e.message }; }
    receipts.push({ task_id: m.task_id, path: m.rec.path, branch: m.rec.branch, ...r });
  }
  const kept = receipts.filter((r) => r.kept); // an add that made nothing: whatever is there is not belay's, so it is not "left"
  const left = receipts.filter((r) => !r.kept && (!r.path_gone || r.error || r.junction_error || (r.worktree_removed && r.branch_deleted === false)));
  return { receipts, left, kept };
}

// The ids a call derives are held (task-id.cjs) from the choice to the write, so a second call in this process cannot choose them; released when the call ends.
async function createWithTrees(E, caller, args, own, opts = {}) {
  const holder = { list: null };
  try { return await createWithTreesOnce(E, caller, args, own, holder, opts); } finally { if (!opts.preview && holder.list && holder.list.taken) require('./task-id.cjs').release(holder.list.taken); } // a preview held no id: releasing its ids would release a hold of another call
}

async function createWithTreesOnce(E, caller, args, own, holder, opts) {
  const list = items(args, { E, caller, own, reserve: !opts.preview }); holder.list = list; const single = W.present(args).tasks === undefined;
  const wanted = list.filter((it) => it.tree);
  if (new Set(list.map((it) => it.id)).size !== list.length) throw err('E_ARGS', 'task.create tasks: two items have the same id');
  const needsRepo = wanted.length || list.some((it) => it.args.tree_of != null);
  const top = needsRepo ? await W.repoOf(E, caller, undefined, 'task.create') : null; // the first await: the rest of the checks are one turn
  // A derived id names a branch and a folder: one a previous store or data dir left in this repository is skipped, as a taken id is.
  for (const it of list) {
    if (!it.derived || !it.tree || !top) continue;
    const dir = (id) => path.join(path.dirname(top), `${path.basename(top)}.worktrees`, id);
    for (let n = 0; n < 100 && (fs.existsSync(dir(it.id)) || await G.branchExists(top, `belay/${it.id}`) || await G.branchVariant(top, `belay/${it.id}`)); n++) {
      const next = require('./task-id.cjs').derive(E, caller, it.args, own, list.taken, !opts.preview);
      if (!next) break;
      it.id = next;
    }
  }
  for (const it of list) { // a tree the sweep was cut inside is not handed out
    const src = typeof it.args.tree_of === 'string' ? rows.current(E.store, 'task', it.args.tree_of) : null;
    if (src) { it.args = await require('./methods-task-amend.cjs').withBase(E, caller, it.args); await W.assertTreeListed(src); }
  }
  const shape = (written) => require('./task-schedule.cjs').annotate(E, single ? written[0] : { tasks: written }); // with when each can start and what runs beside it (F43)

  // A preview (task.create { preview: true }) runs the same checks and the same writes in a transaction that is rolled back, and answers what they came to
  // (task-preview.cjs): no row, no id held, no tree, no ledger event. The git-only checks of the trees run too, with nothing made.
  const dryShape = (trees) => { let shaped; try { E.store.tx(() => { E.assertRunOpen(caller, 'task.create'); shaped = shape(writeAll(E, caller, list, trees, top, own)); throw DRY; }); } catch (e) { if (e !== DRY) throw e; } return shaped; };
  if (opts.preview) {
    const shaped = dryShape(list.map((it) => (it.tree ? planned(top, it) : null)));
    const made = require('./task-preview.cjs').answer(E, shaped, list, single);
    for (let i = 0; i < list.length; i++) if (list[i].tree && !made.tasks[i].existing) await checkTree(top, list[i]); // an item answered with a standing review makes no tree, as in a real create
    return made;
  }

  if (!wanted.length) { // nothing to make: one transaction, all or nothing
    const out = E.store.tx(() => { E.assertRunOpen(caller, 'task.create'); return writeAll(E, caller, list, list.map(() => null), top, own); });
    E.noteWrite(); require('./run-budget.cjs').noteRows(E, caller, out);
    return shape(out);
  }

  // 1. every check, with no git: the real writes in a transaction that is rolled back.
  let collapsed = list.map(() => false), dry = []; // an item answered with a standing review makes no tree: a tree would be an effect with no row
  try {
    E.store.tx(() => { E.assertRunOpen(caller, 'task.create'); dry = writeAll(E, caller, list, list.map((it) => (it.tree ? planned(top, it) : null)), top, own); collapsed = dry.map((r) => r.existing === true); throw DRY; });
  } catch (e) { if (e !== DRY) throw e; }
  const treeFor = list.map((it, i) => (it.tree && !collapsed[i] ? it : null));
  let later = treeFor.map((it, i) => !!it && deferrable(dry[i], it, list)); // true: the plan's build step may make this tree
  // Step 4 judges a deferred item with no tree. If the checks refuse the batch once every such item has none, the clock could turn an accepted batch into
  // that refusal, so no item is deferred: the call makes its trees, and what time cannot give is E_TIMEOUT, never a refusal the preview did not give.
  if (later.some(Boolean)) {
    try {
      E.store.tx(() => { E.assertRunOpen(caller, 'task.create'); writeAll(E, caller, list, list.map((it, i) => (it.tree && !later[i] ? planned(top, it) : null)), top, own); throw DRY; });
    } catch (e) { if (e !== DRY) later = later.map(() => false); }
  }

  // 2. the lock for every new id, then 3. the trees.
  const started = clock();
  return W.exclusiveAll(list.map((it) => `task:${it.id}`), 'a task.create for these ids', async () => {
    const made = [], undone = [];
    try {
      const trees = list.map(() => null), checked = list.map(() => null);
      for (let i = 0; i < list.length; i++) if (treeFor[i]) checked[i] = await checkTree(top, list[i]); // 3a. every git-only check, before any tree
      const limit = budget();
      let slowest = 0, slowestCopy = 0; // a whole tree, and the copy of node_modules in it, which a tree can go without (it then gets a link)
      let must = treeFor.filter((it, i) => it && !later[i]).length; // trees only this call can make: a copy leaves them their time
      // The trees no later step can make come first (those that name a ref, then the rest) and the call stops if there is no time for one. Then the items whose
      // plan's build step makes the tree: one that finds no time is written without a tree (deferred).
      const rank = (i) => (later[i] ? 2 : list[i].tree === 'HEAD' ? 1 : 0);
      const order = [...list.keys()].sort((a, b) => rank(a) - rank(b));
      const asked = treeFor.filter(Boolean).length;
      const deferred = [];
      for (const i of order) {
        if (!treeFor[i]) continue;
        const at = clock(), elapsed = at - started, margin = Math.max(MARGIN_MS, later[i] ? slowest : slowest - slowestCopy);
        if (made.length && elapsed + margin > limit && later[i]) { deferred.push(i); continue; }
        if (made.length && elapsed + margin > limit) {
          throw err('E_TIMEOUT', `task.create stopped before the tree for ${list[i].id}: ${elapsed} ms spent, a further tree needs about ${margin} ms and the call has ${limit} ms; ${made.length} tree${made.length === 1 ? '' : 's'} made so far ${made.length === 1 ? 'is' : 'are'} removed and nothing was written. Create fewer tasks with trees in one call`,
            { elapsed_ms: elapsed, margin_ms: margin, budget_ms: limit, trees_made: made.length, trees_wanted: asked });
        }
        if (!later[i]) must--;
        const room = limit - elapsed - margin - must * Math.max(MARGIN_MS, slowest - slowestCopy);
        trees[i] = await makeTree(E, caller, top, list[i], checked[i], made, undone, room * require('./tree-modules.cjs').COPY_SHARE < slowestCopy ? 0 : room); // a copy that cannot be done is not begun
        const took = clock() - at, copy = (trees[i].copied || trees[i].junctions).reduce((s, c) => s + (c.ms || 0), 0); // done, or tried in vain
        if (took > slowest) { slowest = took; slowestCopy = Math.min(copy, took); }
        if (seamOn() && seam.afterTree) await seam.afterTree(i, trees[i]);
      }
      for (const it of list) { // the trees took time: a tree_of source the sweep removed meanwhile is not handed out
        const src = typeof it.args.tree_of === 'string' ? rows.current(E.store, 'task', it.args.tree_of) : null;
        if (src) await W.assertTreeListed(src);
      }
      // 4. every row, one transaction, every check again on the store as it now is.
      const out = E.store.tx(() => {
        E.assertRunOpen(caller, 'task.create');
        const w = writeAll(E, caller, list, trees, top, own);
        // a standing review that ended between the dry run and now: this item wanted a tree and has none, so nothing is written
        // and one that began to stand while its tree was made would leave the tree with no row: the tree is removed, nothing is written
        w.forEach((r, i) => { if (trees[i] && r.existing === true) throw err('E_BUSY', `task.create: a review now stands for ${list[i].id}, so its tree was removed and nothing was written. Call again`, { op: 'create', task_id: list[i].id }); });
        w.forEach((r, i) => { if (collapsed[i] && r.existing !== true) throw err('E_BUSY', `task.create: the review that stood for ${list[i].id} ended while the call ran; nothing was written. Call again`, { op: 'create', task_id: list[i].id }); });
        return w;
      });
      E.noteWrite(); require('./run-budget.cjs').noteRows(E, caller, out);
      for (const i of deferred) out[i] = { ...out[i], plan_notice: deferredNotice(out[i], made.length, asked) };
      return shape(out);
    } catch (e) {
      const { receipts, left, kept } = await removeMade(made, undone);
      e.detail = { ...(e.detail || {}), rollback: receipts, ...(left.length ? { rollback_incomplete: true, left: left.map((r) => r.path) } : {}), ...(kept.length ? { kept_foreign: kept.map((r) => r.path) } : {}) };
      throw e;
    }
  });
}

module.exports = { createWithTrees, MAX_ITEMS, seam };
