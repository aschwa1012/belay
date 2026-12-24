'use strict';
// methods-worktree.cjs — a worktree and branch per task, made and removed by belay (ADR 0053 decisions 1 to 4). The task row
// records { repo, path, branch, base_ref, base_sha, junctions, ... } in its `worktree` column; task.evaluate judges from that
// base. git runs with fixed argv (git.cjs). A junction is unlinked, after lstat shows it is a link, before git removes the
// tree, because a recursive delete follows a junction into the main checkout (the repository's own CLAUDE.md rule).

const fs = require('node:fs');
const path = require('node:path');
const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const G = require('./git.cjs');
const H = require('./git-hooks.cjs');
const T = require('./tree-guards.cjs');
const A = require('./tree-aside.cjs');
const { strayLinks } = T;
const { isPathId, pathIdMessage } = require('./path-id.cjs');

const DEFAULT_JUNCTIONS = ['node_modules'];
const TERMINAL_WORKER = new Set(['stopped', 'dead', 'forgotten']);

// One create or remove per task at a time, in the owner's process (the only process that serves writes).
const inFlight = new Set();
// A holder that is a removal (kind 'remove') also publishes a promise resolved in its finally, after the key is free, so the sweep can
// wait for exactly the lock's release instead of guessing how many turns that takes.
const releases = new Map(); // key -> { kind, released }
async function exclusive(key, what, fn, kind) {
  if (inFlight.has(key)) throw err('E_BUSY', `${what} is already in flight; nothing was done`, { key });
  inFlight.add(key);
  let release;
  const mine = { kind, released: new Promise((r) => { release = r; }) };
  releases.set(key, mine);
  try { return await fn(); } finally {
    inFlight.delete(key);
    if (releases.get(key) === mine) releases.delete(key);
    release();
  }
}

// Several keys at once, all or none: a key already held refuses the call before anything is taken (task.create with trees).
async function exclusiveAll(keys, what, fn) {
  const held = keys.find((k) => inFlight.has(k));
  if (held !== undefined) throw err('E_BUSY', `${what} is already in flight (${held}); nothing was done`, { key: held });
  for (const k of keys) inFlight.add(k);
  try { return await fn(); } finally { for (const k of keys) inFlight.delete(k); }
}

// A name that becomes a path component must pass the one id grammar (path-id.cjs); it is refused, never rewritten, so two ids
// can never be folded onto one tree.
function pathName(name, field) {
  if (!isPathId(name)) throw err('E_ARGS', `${pathIdMessage(field, name)}; it would name a worktree directory`, { [field]: name });
  return name;
}
// An optional argument sent as null is taken as absent, as the MCP boundary does for most tools.
const present = (args) => Object.fromEntries(Object.entries(args || {}).filter(([, v]) => v !== null && v !== undefined));
const active = (task) => (task && task.worktree && task.worktree.path && !task.worktree.removed_at ? task.worktree : null);

const ENDED_TASK = new Set(['done', 'cancelled']);
const removing = new Map(); // tree path (lower case) -> { task_id, done }: a task.worktreeRemove in flight
// A task's tree as another task may inherit it (task.create tree_of, task.fixFromReview): null when there is none or it was
// removed, E_BUSY while a task.worktreeRemove of it is in flight. The removal checked for open sharers before it began, so a task
// given the tree now would be marked removed under it (ADR 0061). Synchronous, so the caller appends its row in the same turn.
function inheritable(task) {
  const rec = active(task);
  if (!rec) return null;
  const r = removing.get(G.fwd(rec.path).toLowerCase());
  if (r) throw err('E_BUSY', `task ${task.id}'s worktree ${rec.path} is being removed (through task ${r.task_id}), so no task can be given it`, { op: 'worktree_remove', task_id: task.id, removing_through: r.task_id, path: rec.path });
  return rec;
}
// A task's recorded tree must still be one git lists, at that path, and on disk, before it is handed to another task: a sweep cut
// mid-removal, or a leftover directory, leaves a row that names a tree that is not one. Refused, with nothing handed out. A
// repository git cannot list is not proof the tree is gone, so it is trusted as before.
async function assertTreeListed(task) {
  const rec = active(task);
  if (!rec || !rec.repo) return;
  inheritable(task); // a removal in flight is E_BUSY first, before any git call that could wait on it
  let list;
  try { list = await G.worktrees(rec.repo); } catch { return; }
  const hit = list.find((x) => G.samePath(x.path, rec.path));
  if (hit && fs.existsSync(rec.path)) return; // a tree left on another branch, or mid-rebase, is still the worker's live tree
  throw err('E_PRECONDITION', `task ${task.id} has the recorded worktree ${rec.path}, which git does not list now, or which is not on disk (a removal was cut or left it); belay worktree remove ${task.id} records its removal; then repeat the call: fix_from_review makes the fix with no tree, and tree_of ${task.id} is refused once its tree is removed, so leave tree_of out`, { task_id: task.id, path: rec.path, branch: rec.branch, tree_gone: true });
}
// The other tasks whose recorded, not removed, tree is `dir`: a fix task and the work it fixes share one.
const sharers = (E, id, dir) => rows.currentAll(E.store, 'task').filter((t) => t.id !== id && active(t) && G.samePath(active(t).path, dir));
// `sharing` is every other task on the same tree or branch; openSharer is the first of them that is not done or cancelled, and shares `task`'s tree or its branch (a fix works on the work's branch, so
// merging or removing either one takes the other's unreviewed commits with it), or null.
function sharing(E, task) {
  const rec = task.worktree;
  if (!rec || !rec.branch) return [];
  const tree = active(task);
  return rows.currentAll(E.store, 'task').filter((t) => t.id !== task.id && t.worktree && (
    (t.worktree.branch === rec.branch && G.samePath(t.worktree.repo, rec.repo)) || (tree && active(t) && G.samePath(active(t).path, tree.path))));
}
function openSharer(E, task) { return sharing(E, task).find((t) => !ENDED_TASK.has(t.state)) || null; }

function requireTask(E, id, method) {
  if (!id || typeof id !== 'string') throw err('E_ARGS', `${method} needs a task_id`);
  const t = rows.current(E.store, 'task', id);
  if (!t) throw err('E_NOT_FOUND', `no task row exists for ${id}`, { task_id: id });
  return t;
}

// The repository a call acts on: the argument, else the caller's run row's project_dir (the run's config directory). The
// orchestrator is held to its run's repository: a repo whose top level is another one is refused (check finding 4), and a run
// that records no project directory gives it none to act on. The operator may name any repository.
async function repoOf(E, caller, repo, method) {
  const run = rows.current(E.store, 'run', caller.run_id);
  const own = run && run.project_dir;
  if (caller.role !== 'operator' && !own) throw err('E_ARGS', `${method}: run ${caller.run_id} records no project directory, so the orchestrator has no repository to act on; the operator starts belay run from the repository, beside its belay.config.json`, { run_id: caller.run_id });
  const dir = repo === undefined ? own : repo;
  if (!dir) throw err('E_ARGS', `${method} needs repo: run ${caller.run_id} records no project directory to default to; pass --repo <dir>`, { run_id: caller.run_id });
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw err('E_ARGS', `${method}: repo must be an absolute path`, { repo: dir });
  const top = await G.toplevel(dir);
  if (caller.role !== 'operator' && repo !== undefined) {
    const runTop = await G.toplevel(own);
    if (!G.samePath(top, runTop)) throw err('E_ROLE', `${method}: ${top} is not this run's repository (${runTop}); another repository is the operator's to name`, { repo: top, run_repo: runTop });
  }
  return top;
}

function junctionList(junction) {
  const list = junction === undefined || junction === null ? DEFAULT_JUNCTIONS : junction;
  if (!Array.isArray(list) || list.some((j) => typeof j !== 'string' || !j || path.isAbsolute(j) || j.split(/[\\/]/).includes('..'))) {
    throw err('E_ARGS', 'junction must be an array of repository-relative directory names without ..', { junction });
  }
  return list;
}

// Makes each junction (a directory symlink off Windows) whose source exists (one whose source is absent is left out, unrecorded), keeps it only if git ignores it in the new tree.
// `made` is filled as each link is made, so a failure part way leaves the caller's rollback a full list to unlink.
async function makeJunctions(top, wtPath, list, made = [], skipped = []) {
  for (const rel of list) {
    const target = path.join(top, rel), link = path.join(wtPath, rel);
    if (!fs.existsSync(target)) continue; // nothing to link: not a skip worth recording, so the reply stays silent about it
    if (fs.existsSync(link)) { skipped.push({ path: rel, reason: 'the worktree already has this path from git' }); continue; }
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    const ignored = await G.run(wtPath, ['check-ignore', '-q', '--', rel]);
    if (!ignored.ok) {
      fs.unlinkSync(link);
      skipped.push({ path: rel, reason: 'git does not ignore it here, so git status would list its contents' });
      continue;
    }
    made.push({ path: G.fwd(link), target: G.fwd(target) });
  }
  return { made, skipped };
}

// The recorded junctions that are still a link, or gone. One that is a real folder now (npm install puts its own node_modules in the
// link's place) is ordinary content of the tree: the removal's link walk goes into it.
function stillLinks(junctions) {
  return (junctions || []).filter((j) => {
    try { return fs.lstatSync(j.path).isSymbolicLink(); } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  });
}

// `inTree` (a removal's, tree-guards.cjs treeCheck) throws when a path is reached through a link, so it is not in the tree.
function unlinkJunctions(junctions, inTree = () => {}) {
  const unlinked = [];
  for (const j of junctions || []) {
    let st;
    try { st = fs.lstatSync(j.path); inTree(j.path); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!st.isSymbolicLink()) throw err('E_PRECONDITION', `${j.path} is not a link; belay removes nothing under it`, { path: j.path });
    fs.unlinkSync(j.path);
    if (fs.existsSync(j.path)) throw err('E_INTERNAL', `${j.path} is still there after its unlink`, { path: j.path });
    unlinked.push(j.path);
  }
  return unlinked;
}

// Who is in a directory (tree-holder.cjs, the one definition): the worker whose folder is it or under it, or the holder of its work lease.
const under = (p, dir) => { const a = G.fwd(p).replace(/\/+$/, ''), b = G.fwd(dir).replace(/\/+$/, ''); return G.samePath(a, b) || G.samePath(a.slice(0, b.length + 1), `${b}/`); };
const liveWorkerIn = (E, dir) => require('./tree-holder.cjs').inTree(E, dir);

// Unlinks the junctions, removes the tree and (unless `keepBranch`, for a branch belay did not make) the branch; never throws,
// returns what happened.
async function rollback(top, rec, { keepBranch = false } = {}) {
  const out = { junctions: [], worktree_removed: false, branch_deleted: false };
  // path_gone is the directory's own fact: git can exit non-zero after deleting part of a tree, or zero and leave one behind.
  const done = () => { out.path_gone = !fs.existsSync(rec.path); return out; };
  try { out.junctions = unlinkJunctions(rec.junctions); } catch (e) { out.junction_error = e.message; return done(); }
  const r = await G.run(top, ['worktree', 'remove', '--force', '--', rec.path]);
  out.worktree_removed = r.ok;
  if (!r.ok) out.worktree_error = r.stderr;
  else if (!keepBranch) out.branch_deleted = (await G.run(top, ['branch', '-D', '--', rec.branch])).ok;
  return done();
}

// The undo of a `worktree add` that failed. Only what this call provably made is removed: git lists a worktree at the path, on
// the branch, at the base commit. A failed add that made nothing (the branch or the path appeared between the check and the add)
// leaves whatever is there alone, and the receipt says so.
async function undoAdd(top, rec, baseSha) {
  let listed = null;
  try { listed = (await G.worktrees(top)).find((x) => G.samePath(x.path, rec.path)) || null; } catch { /* unreadable: nothing is proven */ }
  if (!listed || listed.branch !== rec.branch || listed.head !== baseSha) {
    return { junctions: [], worktree_removed: false, branch_deleted: false, path_gone: !fs.existsSync(rec.path), kept: `git lists no worktree at ${rec.path} on branch ${rec.branch} at the base, so belay made none and removed nothing` };
  }
  return rollback(top, { ...rec, junctions: [] });
}

// A task that is leased or released has a worker already working, or its work handed back, in the worker's directory; a tree made
// now would be one the work is not in, and its evaluation would judge it there (ADR 0058 amendment 1). Refused, naming the holder.
function assertNotLeased(E, task) {
  const l = rows.currentLeaseForTask(E.store, task.id);
  const live = l && !l.released_at ? l : null;
  if (!live && task.state !== 'assigned' && task.state !== 'released') return;
  const who = live ? `${live.holder_role} ${live.holder} holds lease ${live.id} on it` : `it is ${task.state}${l && l.holder ? `, last held by ${l.holder_role} ${l.holder}` : ''}`;
  throw err('E_PRECONDITION', `task ${task.id} gets no worktree once it is leased or released: ${who}, and that work is in the holder's directory; create a new task for work in a new tree`,
    { task_id: task.id, state: task.state, holder: l ? l.holder : null, holder_role: l ? l.holder_role : null, lease_id: l ? l.id : null, lease_released: l ? !!l.released_at : null });
}

// This process's creation time from the process snapshot, for an integration row's `owner_boot` (ADR 0053 amendment 2). The
// probe never waits (ADR 0048 decision 3): the first worktree or integration call this owner serves starts it, so it has
// normally settled before the first merge, which needs a task worktree first; a merge before then records null, as a
// snapshot that cannot be read does. An owner told its own creation time at start uses that instead. Only a long-lived
// owner (`ownerOpts.longLived`: the run's, or an orchestrator adapter's) starts the probe: its snapshot child holds the
// event loop, so a CLI write's owner would wait for it before exiting (up to the snapshot timeout). Any other owner records
// null, which a later check reads as not proven.
const NO_BOOT = async () => null;
let ownProbe = null;
function ownBootProbe(E) {
  const o = E && E.owner && E.owner.opts ? E.owner.opts : null;
  if (o && Number.isFinite(o.created)) return async () => o.created;
  if (!o || o.longLived !== true) return NO_BOOT;
  if (!ownProbe) ownProbe = require('./proc-identity.cjs').ownCreatedProbe(process.pid);
  return ownProbe;
}
const ownBoot = (E) => ownBootProbe(E)();

async function worktreeCreate(E, caller, args) {
  ownBootProbe(E);
  requireTask(E, args.task_id, 'task.worktreeCreate');
  args = present(args);
  if (args.path !== undefined && caller.role !== 'operator') throw err('E_ROLE', 'task.worktreeCreate: an explicit path is the operator\'s; the orchestrator takes the default', { field: 'path' });
  // A junction is a link out of the tree; only the operator names one (check finding 4). The orchestrator gets node_modules.
  if (args.junction !== undefined && caller.role !== 'operator') throw err('E_ROLE', 'task.worktreeCreate: junction is the operator\'s; the orchestrator takes the default node_modules', { field: 'junction' });
  const junctions = junctionList(args.junction);
  return exclusive(`task:${args.task_id}`, `a worktree call for task ${args.task_id}`, async () => {
    const task = requireTask(E, args.task_id, 'task.worktreeCreate');
    require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, task); // a live run's task is that run's: no tree or branch cut onto it
    if (task.state === 'done') throw err('E_TASK_DONE', `task ${task.id} is done, so it gets no new worktree`, { task_id: task.id, state: 'done' });
    assertNotLeased(E, task);
    const had = active(task);
    if (had) throw err('E_EXISTS', `task ${task.id} already has worktree ${had.path} on branch ${had.branch}`, { task_id: task.id, worktree: had });
    const top = await repoOf(E, caller, args.repo, 'task.worktreeCreate');
    const baseRef = args.base === undefined ? 'HEAD' : args.base;
    const baseSha = await G.commitOf(top, baseRef);
    const dirName = args.path === undefined ? pathName(task.id, 'task_id') : null;
    const branch = await G.validBranch(top, args.branch === undefined ? `belay/${task.id}` : args.branch);
    if (await G.branchExists(top, branch)) throw err('E_EXISTS', `branch ${branch} already exists; name another or remove it`, { branch });
    const variant = await G.branchVariant(top, branch);
    if (variant) throw err('E_EXISTS', `branch ${branch} is another spelling of the existing branch ${variant}, and refs compare equal on some hosts; name another`, { branch, existing: variant });
    // A given path is spelled as git spells it (8.3 short names and junctions expanded, through its nearest existing ancestor) before
    // anything uses it, so the add, the undo's comparison with `git worktree list` and the recorded row all carry one spelling.
    const wtPath = G.fwd(args.path !== undefined ? require('./lock.cjs').canonicalDir(path.resolve(args.path)) : path.join(path.dirname(top), `${path.basename(top)}.worktrees`, dirName));
    if (fs.existsSync(wtPath) && fs.readdirSync(wtPath).length) throw err('E_EXISTS', `${wtPath} exists and is not empty`, { path: wtPath });
    await H.mustAdd(top, ['worktree', 'add', '-b', branch, '--', wtPath, baseSha], `the worktree for task ${task.id} could not be added`, () => undoAdd(top, { path: wtPath, branch }, baseSha));
    const rec = { repo: top, path: wtPath, branch, base_ref: baseRef, base_sha: baseSha, junctions: [], junctions_skipped: [], created_at: Date.now(), created_by: E.writtenBy(caller), removed_at: null };
    const lp = await require('./long-paths.cjs').noteFor(top, baseSha, wtPath); if (lp) rec.long_paths = lp;
    try {
      await makeJunctions(top, wtPath, junctions, rec.junctions, rec.junctions_skipped);
      const cf = await require('./claude-files.cjs').copyInto(top, wtPath); if (cf) rec.claude_files = cf;
      const row = E.store.tx(() => {
        E.assertRunOpen(caller, 'task.worktreeCreate');
        const fresh = rows.current(E.store, 'task', task.id);
        if (fresh.state === 'done' || active(fresh)) throw err('E_EXISTS', `task ${task.id} changed while its worktree was made`, { task_id: task.id, state: fresh.state });
        assertNotLeased(E, fresh); // an assign that landed while the tree was made
        return rows.append(E.store, 'task', { ...fresh, worktree: rec }, E.writtenBy(caller), Date.now());
      });
      E.noteWrite();
      return row;
    } catch (e) {
      const undone = await rollback(top, rec);
      e.detail = { ...(e.detail || {}), rollback: undone };
      throw e;
    }
  });
}

async function worktreeRemove(E, caller, args) {
  ownBootProbe(E);
  args = present(args);
  requireTask(E, args.task_id, 'task.worktreeRemove');
  for (const k of ['force', 'delete_branch']) if (args[k] !== undefined && typeof args[k] !== 'boolean') throw err('E_ARGS', `task.worktreeRemove: ${k} must be a boolean`, { field: k });
  return exclusive(`task:${args.task_id}`, `a worktree call for task ${args.task_id}`, async () => {
    let task = requireTask(E, args.task_id, 'task.worktreeRemove');
    require('./worker-run-guard.cjs').refuseOtherRunTask(E, caller, task); // nor its tree removed, forced or not
    const key = G.fwd(task.worktree && task.worktree.path ? task.worktree.path : '').toLowerCase();
    // A sharer's removal of this same tree in flight is waited for: this call then reports it already removed, never a second git.
    while (active(task) && removing.has(key)) {
      const by = removing.get(key).task_id;
      await removing.get(key).done.catch(() => {});
      task = requireTask(E, args.task_id, 'task.worktreeRemove');
      if (!active(task)) return { ...task, removal: { already: true, removed_through: by } };
    }
    // Removed already, through a task that shares the tree: the same answer, whichever call came first.
    if (!active(task) && task.worktree && task.worktree.removed_through) return { ...task, removal: { already: true, removed_through: task.worktree.removed_through } };
    const rec = active(task);
    if (!rec) throw err('E_NOT_FOUND', `task ${task.id} has no belay worktree to remove`, { task_id: task.id, worktree: task.worktree || null });
    // Claimed in this turn, before any await: a sharer's call that arrives from here on waits for this one (ADR 0060).
    let finish;
    const mine = { task_id: task.id, done: new Promise((r) => { finish = r; }) };
    removing.set(key, mine);
    try {
      if (caller.role !== 'operator') { // as create does: the orchestrator acts on its run's repository only
        const runTop = await repoOf(E, caller, undefined, 'task.worktreeRemove');
        if (!G.samePath(rec.repo, runTop)) throw err('E_ROLE', `task.worktreeRemove: task ${task.id}'s tree is in ${rec.repo}, not this run's repository (${runTop}); another repository is the operator's to name`, { repo: rec.repo, run_repo: runTop });
      }
      // A fix task shares the tree and branch of the work it fixes (task.fixFromReview): one still being worked keeps the tree.
      const open = openSharer(E, task);
      if (open) throw err('E_PRECONDITION', `task ${open.id} (${open.state}) is worked in the same tree or branch ${rec.path}; finish or cancel it first`, { task_id: open.id, state: open.state, path: rec.path });
      return await removeShared(E, caller, args, task, rec);
    } finally { if (removing.get(key) === mine) removing.delete(key); finish(); }
  }, 'remove');
}

// Removes the tree and records the removal on the task and on every task that shares the tree.
async function removeShared(E, caller, args, task, rec) {
  const out = await removeTree(E, rec, { force: args.force, delete_branch: args.delete_branch, owner: task.id }, `task ${task.id}`);
  // The sweep leaves a tree git dropped but the disk kept as it is: the row still says it is there, so belay worktree remove can finish it.
  if (args.noRecordLeftover === true && out.leftover) return { ...task, removal: out };
  // No second run-open check here: the tree is already gone, and a row that still named it would be the false one.
  const row = E.store.tx(() => {
    const done = { ...rec, removed_at: Date.now(), removed_by: E.writtenBy(caller), forced: out.forced, already_gone: out.already_gone, branch_deleted: out.branch_deleted, leftover: out.leftover, ...(out.kept_by ? { kept_by: out.kept_by } : {}) };
    for (const s of sharers(E, task.id, rec.path)) rows.append(E.store, 'task', { ...s, worktree: { ...s.worktree, ...done, inherited_from: s.worktree.inherited_from, removed_through: task.id } }, E.writtenBy(caller), Date.now());
    const fresh = rows.current(E.store, 'task', task.id);
    return rows.append(E.store, 'task', { ...fresh, worktree: done }, E.writtenBy(caller), Date.now());
  });
  E.noteWrite();
  return { ...row, removal: out };
}

// git's name for what a tree has checked out (the full ref), or null when HEAD is detached.
async function symbolicHead(dir) {
  const r = await G.run(dir, ['symbolic-ref', '-q', 'HEAD']);
  return r.ok ? r.stdout.trim() : null;
}

// A tree whose HEAD is off its recorded branch may hold commits no branch reaches, so removing it would drop them (ADR 0065).
async function assertOnBranch(rec, what) {
  const head = await symbolicHead(rec.path);
  if (head === `refs/heads/${rec.branch}` && await G.branchExists(rec.repo, rec.branch)) return;
  const now = head ? `on ${head}` : 'detached';
  throw err('E_PRECONDITION', `${what}'s worktree is not on its branch ${rec.branch} (HEAD is ${now}), so removing it could drop commits no branch reaches; move it back to the branch, or pass force`, { path: rec.path, branch: rec.branch, head: head || null });
}

// task.worktreeSweep's removal of one task's tree (ADR 0065): the same exclusion and record as task.worktreeRemove, without force.
// Null when the task has no tree to remove now; { removed_elsewhere, removed_through } when another call removed it first.
async function removeForSweep(E, caller, task0) {
  // A removal through this very task holds its per-task lock, which would refuse the sweep as E_BUSY. Wait for the lock's release
  // (a removal waits only on removal claims, never on the sweep, so there is no cycle). Any other holder, a create, still refuses.
  const lockKey = `task:${task0.id}`;
  let waited = false;
  while (releases.has(lockKey) && releases.get(lockKey).kind === 'remove') { waited = true; await releases.get(lockKey).released; }
  const elsewhere = (t, by) => ({ removed_elsewhere: true, removed_through: (t.worktree && t.worktree.removed_through) || by || t.id });
  return exclusive(lockKey, `a worktree call for task ${task0.id}`, async () => {
    let task = requireTask(E, task0.id, 'task.worktreeSweep');
    let rec = active(task);
    if (!rec) return waited ? elsewhere(task) : null;
    const key = G.fwd(rec.path).toLowerCase();
    // A sharer's removal of this tree in flight is waited for, as task.worktreeRemove does: the sweep then finds the tree
    // removed or, if that removal failed, removes it itself. Waiting reports the tree's true end state; skipping would not.
    while (removing.has(key)) {
      const by = removing.get(key).task_id;
      await removing.get(key).done.catch(() => {});
      task = requireTask(E, task0.id, 'task.worktreeSweep');
      rec = active(task);
      if (!rec) return elsewhere(task, by);
    }
    const open = openSharer(E, task);
    if (open) throw err('E_PRECONDITION', `task ${open.id} (${open.state}) is worked in the same tree or branch ${rec.path}`, { task_id: open.id, state: open.state, path: rec.path });
    // Claimed in this turn, before any await, so a call that arrives from here on waits for this one.
    let finish;
    const mine = { task_id: task.id, done: new Promise((r) => { finish = r; }) };
    removing.set(key, mine);
    try { return await removeShared(E, caller, { force: false, noRecordLeftover: true }, task, rec); } finally { if (removing.get(key) === mine) removing.delete(key); finish(); }
  }, 'remove');
}

function refuseLiveWorker(E, rec, what) {
  const w = liveWorkerIn(E, rec.path);
  if (!w) return;
  let label = null; // the first task's tree is the home of a shared reviewer: say so, since stopping it ends that label's reviews
  try { for (const [l, s] of require('./review-share.cjs').serving(E.store, w.run_id)) if (s.worker === w.id) label = l; } catch { /* the plain refusal */ }
  throw err('E_WORKER_LIVE', `worker ${w.id} (${w.state}) ${w.via === 'review_lease' ? 'is reviewing the work in' : w.via === 'process_folder' ? 'still runs in' : 'works in'} ${rec.path}; stop it (or wait for its review to be handed back) before removing ${what}'s worktree${label ? `. It is the reviewer for share label ${label}: stopping it ends that label's reviews, so amend the tasks still to be reviewed to a review of their own first` : ''}`, { worker_id: w.id, state: w.state, path: rec.path, ...(label ? { share: label } : {}) });
}

async function refuseDirty(rec, at, what) {
  const dirty = await G.dirtyPaths(at);
  if (dirty.length) throw err('E_PRECONDITION', `${what}'s worktree has ${dirty.length} uncommitted path(s); commit them, or pass force to discard them`, { path: rec.path, dirty: dirty.slice(0, 50) });
}

// Searches the tree under its private name `at` for links, unlinks them and has git delete the rest. The receipt names the paths by the
// tree's own path. Nothing is touched until the walk has read every directory and the head is pinned (ADR 0065 amendment 3): a tree
// whose links cannot all be found, or whose head cannot be kept by a ref, stays.
async function deleteAside(rec, at, args, what, out, force) {
  if (!fs.existsSync(at)) { await G.must(rec.repo, ['worktree', 'remove', '--', at], `git's entry for ${what}'s worktree could not be removed`); return; } // cut after the last file: only git's entry is left
  if (A.begun(at)) await G.run(rec.repo, ['worktree', 'repair', at]); // git removes no tree without its .git file
  if (!force) await refuseDirty(rec, at, what); // again: the program that held up the rename may have written until then, and none can reach the tree by its path now
  const moved = (p) => `${at}${G.fwd(p).slice(G.fwd(rec.path).length)}`, own = (p) => `${rec.path}${p.slice(at.length)}`;
  const junctions = stillLinks((rec.junctions || []).map((j) => ({ path: moved(j.path) })));
  const inTree = T.treeCheck(at), breathe = T.breather(); // a pnpm folder holds thousands of links
  const stray = await T.strayLinks(at, junctions);
  if (args.noPin !== true) {
    if (!args.owner) throw err('E_INTERNAL', `a removal of ${what}'s worktree named no owner for its pin`);
    out.kept_by = await T.pinHead({ ...rec, path: at }, args.owner);
  }
  const unlinkEach = async (links, into) => { for (const l of links) { await breathe(); into.push(...unlinkJunctions([l], inTree).map(own)); } };
  try {
    await unlinkEach(junctions, out.junctions_unlinked);
    await unlinkEach(stray, out.links_unlinked);
  } catch (e) { throw T.partlyUnlinked(e, [...out.junctions_unlinked, ...out.links_unlinked]); }
  const r = await G.run(rec.repo, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', at]);
  // A failed remove that git still lists can be retried, so it is refused. One git has dropped (it deleted part of the tree,
  // then a file it could not delete stopped it) can never be retried: the removal is recorded, and what was left is named.
  if (!r.ok && await A.listed(rec.repo, at)) throw G.failure(r, `${what}'s worktree could not be removed`);
  const left = [];
  if (fs.existsSync(at)) left.push(`git dropped the worktree but left ${at} on disk${r.ok ? '' : ` (${r.stderr.split('\n')[0]})`}`);
  if (fs.existsSync(rec.path)) left.push(`the tree is removed, but another program made ${rec.path} again meanwhile, and what is in it is left on disk`);
  if (left.length) {
    out.leftover = true;
    out.leftover_note = `${left.join('; ')}; belay deleted nothing more`;
  }
}

// The shared removal (a task's tree, or an integration's): refuses a live worker in it and a dirty tree unless force, gives the tree a
// private name, unlinks its links, removes it, and with delete_branch deletes the branch the safe way.
async function removeTree(E, rec, args, what) {
  refuseLiveWorker(E, rec, what);
  // A removal that was cut left the tree under its private name (tree-aside.cjs). One git had not begun to delete is put back and
  // judged as any other; one it had begun on is finished there.
  let at = await A.find(rec);
  if (at && !A.begun(at)) {
    if (!(await A.back(rec, at))) throw err('E_PRECONDITION', `an earlier removal of ${what}'s worktree was cut and left it at ${at}; it could not be put back at ${rec.path} (something is there, or a program works in the tree), so nothing was removed; clear that, then repeat the removal`, { path: rec.path, tree_at: at });
    at = null;
  }
  const cut = at !== null;
  const out = { junctions_unlinked: [], links_unlinked: [], forced: args.force === true, already_gone: false, leftover: false, branch_deleted: false };
  if (!cut && !fs.existsSync(rec.path)) {
    out.already_gone = true;
  } else if (!cut && !(await G.worktrees(rec.repo)).some((x) => G.samePath(x.path, rec.path))) {
    // git no longer knows this tree (an earlier remove it could not finish): nothing git could do is left, so it is recorded.
    out.leftover = true;
    out.leftover_note = `git no longer lists ${rec.path} as a worktree; the directory is left on disk and belay deleted nothing`;
  } else {
    if (!cut) {
      if (args.force !== true) await refuseDirty(rec, rec.path, what);
      if (rec.branch && args.force !== true) await assertOnBranch(rec, what);
      refuseLiveWorker(E, rec, what); // again, after the git calls: from the rename on, none can start in the tree
      at = await A.park(rec, what, args.force === true);
    }
    try { await deleteAside(rec, at, args, what, out, cut || args.force === true); } catch (e) { throw await A.undo(rec, at, e); }
  }
  if (args.delete_branch === true && rec.branch) {
    const r = await G.run(rec.repo, ['branch', '-d', '--', rec.branch]);
    out.branch_deleted = r.ok;
    if (!r.ok) out.branch_kept = `git branch -d refused: ${r.stderr.split('\n')[0]}`;
  }
  return out;
}

// A task with a belay worktree is worked and judged there and nowhere else (ADR 0058 amendment 1): a directory that is not that tree
// is refused, naming both, because a worker writes where it runs and its directory cannot change once it is running.
function assertTaskTree(task, dir, what, remedy) {
  const tree = active(task);
  if (!tree || !dir || G.samePath(path.resolve(dir), path.resolve(tree.path))) return;
  throw err('E_PRECONDITION', `task ${task.id} has its own worktree ${tree.path}, but ${what} is ${G.fwd(dir)}; ${remedy}`,
    { task_id: task.id, task_worktree: tree.path, worktree: G.fwd(dir) });
}

// A task's own diff base (task.create `base`, try-2 gap 3): a commit or ref, never an option.
function baseArg(v) {
  if (typeof v !== 'string' || !v.trim() || v.startsWith('-') || v.length > 200 || /[\u0000-\u001f\u007f]/.test(v)) throw err('E_ARGS', 'task.create base must be a commit or ref (a non-empty string of at most 200 characters, not starting with -, no control characters)', { field: 'base' });
  return v;
}

// task.evaluate's worktree and base (ADR 0053 decision 4): the arguments when given, else the task's own `base` (gap 3), else its
// recorded worktree's base.
// A worktree argument that is not the task's recorded tree is refused (assertTaskTree), whoever passes it.
function evaluateTarget(task, args) {
  const rec = task.worktree && task.worktree.base_sha ? task.worktree : null;
  if (args.worktree !== undefined) assertTaskTree(task, args.worktree, 'the worktree to evaluate in', 'leave worktree out to evaluate it in its own (the merged head is checked by integrate, whose checks run on its tree; task_evaluate judges a task against its own base, so another tree is not that check)');
  const worktree = args.worktree !== undefined ? args.worktree : (active(task) || {}).path;
  if (!worktree || typeof worktree !== 'string') throw err('E_ARGS', `task.evaluate needs the worktree the acceptance criteria run in; task ${task.id} has no belay worktree to default to: pass worktree, or give the task its own with task_worktree`, { task_id: task.id });
  if (args.base !== undefined) return { worktree, base: args.base, baseSource: 'arg' };
  if (task.base) return { worktree, base: task.base, baseSource: 'task' };
  return rec ? { worktree, base: rec.base_sha, baseSource: 'recorded' } : { worktree, base: undefined, baseSource: undefined };
}

module.exports = { exclusiveAll, undoAdd, ownBoot, ownBootProbe, worktreeCreate, worktreeRemove, removeTree, removeForSweep, symbolicHead, rollback, stillLinks, makeJunctions, junctionList, repoOf, evaluateTarget, baseArg, assertTaskTree, sharing, openSharer, exclusive, active, inheritable, assertTreeListed, present, pathName, liveWorkerIn, strayLinks, under };
