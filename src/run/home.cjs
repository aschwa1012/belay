'use strict';
// home.cjs — a Claude Code worker that goes to its work (proposed ADR 0089 piece 1). It starts in a home folder belay makes for it,
// <data>/workers/<id>/home: outside every tree and outside the indexed folders, so it holds no task's files and is in no tree. The folder
// that holds the run's trees is added to the session with `--add-dir`, so the worker reads and writes in whichever tree its task names,
// by absolute path (the task text says which: tree-line.cjs). The worker row's `worktree` is that folder. A resume, restart, relaunch
// or adoption starts in it again, with the add-dirs recorded in <worker dir>/home.json (a fact belay wrote, never read from the worker).
// A pass-mode worker that loads its own instruction files keeps this folder on its row, but its process starts in its task's tree (coder-tree.cjs).
// A review task's worker goes the same way: its tree is the reviewed work's (the spawn names it as its folder), so the reviewer occupies no tree
// by its folder and its review line tells it where the work is. A spawn with no task, a task with no tree of its own, a review whose spawn names
// no reviewed tree, and every Codex worker keep starting in the folder they were given.
const fs = require('node:fs');
const path = require('node:path');
const H = require('../core/home-folder.cjs');
const LSET = require('./lease-set.cjs');

const fwd = (p) => String(p).replace(/\\/g, '/');
const FILE = 'home.json';
const isHome = (w) => !!w && H.isHome(w.worktree, w.id);

// The task's own live tree path, or null (none, removed, or a review task, which has none of its own: plan() finds the reviewed tree).
function ownTree(task) {
  const wt = task && task.worktree;
  if (!wt || typeof wt.path !== 'string' || !wt.path || wt.removed_at) return null;
  return task.acceptance && task.acceptance.verdict === true ? null : fwd(wt.path);
}

const parentOf = (tree) => path.posix.dirname(fwd(path.resolve(tree)));
const same = (a, b) => fwd(path.resolve(a)).toLowerCase() === fwd(path.resolve(b)).toLowerCase();

// The tree of a task a review judges (its `depends_on`, live and not removed) that is `worktree`, or null: a reviewer spawned in some other folder is not placed.
async function reviewedTreeAt(core, task, worktree) {
  for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
    let d = null;
    try { d = await core.task.get({ task_id: id }); } catch { d = null; }
    const wt = d && d.worktree;
    if (wt && typeof wt.path === 'string' && wt.path && !wt.removed_at && same(wt.path, worktree)) return fwd(path.resolve(wt.path));
  }
  return null;
}

// A spawn's plan: { plan, task }: `plan` is { home, tree, addDir } when the worker goes to its task's tree, else null (it starts where it was told); `task` is the
// task row read to decide (null when none was read), which the spawn's holder check reuses instead of reading the task again.
async function plan({ core, dataDir, workerId, substrate, taskId, worktree }) {
  if (substrate !== 'claude-code' || !taskId || typeof worktree !== 'string' || !worktree) return { plan: null, task: null };
  let task = null;
  try { task = await core.task.get({ task_id: taskId }); } catch { return { plan: null, task: null }; }
  const review = !!(task && task.acceptance && task.acceptance.verdict === true);
  const tree = review ? await reviewedTreeAt(core, task, worktree) : ownTree(task);
  if (!tree || !same(worktree, tree)) return { plan: null, task };
  const dir = require('./launch.cjs').workerDir(dataDir, workerId);
  return { plan: { home: H.homeOf(dir), tree: fwd(path.resolve(tree)), addDir: parentOf(tree) }, task };
}

const filePath = (w) => path.join(w.dir, FILE);
function readFile(w) {
  try { const j = JSON.parse(fs.readFileSync(filePath(w), 'utf8')); return { cwd: typeof j.cwd === 'string' ? j.cwd : null, add_dirs: Array.isArray(j.add_dirs) ? j.add_dirs.filter((d) => typeof d === 'string' && d) : [], trees: Array.isArray(j.trees) ? j.trees.filter((d) => typeof d === 'string' && d) : [] }; } catch { return { add_dirs: [], trees: [] }; }
}

// Makes the folder and records what the plan said; `w.workTree` is the tree the worker was made for.
function make(w, p) {
  fs.mkdirSync(p.home, { recursive: true });
  w.workTree = p.tree;
  record(w, { add_dirs: [p.addDir], trees: [p.tree] });
}

// Adds to home.json what a launch needs: the trees' parents, and the trees themselves (their instruction files are excluded). Returns the file's content.
function record(w, more) {
  const have = readFile(w); const cwd = w.startDir ? fwd(w.startDir) : have.cwd; // cwd: where this launch starts when it is not simply the home (coder-tree.cjs), else what an earlier launch wrote (a manager that has only adopted the worker, whose process may still run there); the core reads it before it removes a tree (core/home-folder.cjs startedIn)
  const add = [...new Set([...have.add_dirs, ...more.add_dirs])]; const trees = [...new Set([...have.trees, ...more.trees])];
  if (add.length !== have.add_dirs.length || trees.length !== have.trees.length || (cwd && cwd !== have.cwd)) {
    try { fs.writeFileSync(filePath(w), JSON.stringify({ home: fwd(w.worktree), ...(cwd ? { cwd } : {}), add_dirs: add, trees }, null, 2) + '\n'); } catch { /* a launch that cannot add its folder fails at the surface gate */ }
  }
  return { add_dirs: add, trees };
}

// The tree the worker's current task is worked in: its lease set's entry for the task, else the tree it was made for. null for a worker that
// is not in a home folder (its folder is its tree) or when nothing names one.
function treeOf(w) {
  if (!isHome(w)) return null;
  const set = w.leaseSet instanceof Map ? [...w.leaseSet.values()] : [];
  const mine = set.find((e) => e.task_id === w.taskId && e.tree);
  return (mine && mine.tree) || w.workTree || null;
}

// The folder git questions about the worker's work are asked in: its tree, else its folder (null for a home worker with no known tree).
const gitDirOf = (w) => treeOf(w) || (isHome(w) ? null : w.worktree); // a home is never asked: it lies in the data dir, which may lie in a repository that is not the work

// What the launch adds: `--add-dir` values and the trees to exclude instruction files of. A home worker only; [] otherwise.
function dirsOf(w) {
  if (!isHome(w)) return { add_dirs: [], trees: [] };
  const held = (w.leaseSet instanceof Map ? [...w.leaseSet.values()] : []).map((e) => e.tree).filter(Boolean);
  return record(w, { add_dirs: held.map(parentOf), trees: held });
}

// What a spawn asks before it writes anything: its plan, the core's check-only assign (for a home worker, as a Claude Code worker in a folder of its own), and the stand-down channel
// check. Throws the refusal; returns the plan ({ home, tree, addDir } or null).
async function admit({ manager, ctx, core, dataDir, workerId, substrate, taskId, worktree, fwd: toFwd, fail }) {
  const pl = await plan({ core, dataDir, workerId, substrate, taskId, worktree });
  if (!taskId) return pl.plan;
  await core.task.assign({ task_id: taskId, check_only: true, worker_id: workerId, worktree: pl.plan ? pl.plan.home : typeof worktree === 'string' ? toFwd(path.resolve(worktree)) : worktree, ...(pl.plan ? { substrate } : {}) });
  const no = await require('./stand-down.cjs').channelRefusal(manager, ctx, taskId, workerId, pl.task); // a holder with no channel from here: refused before any write
  if (no) fail(no.code, no.message, no.detail);
  return pl.plan;
}

// The folders the launch's hygiene settings exclude instruction files of: the trees, the folders added, and everything directly under an added folder (the sibling trees; `<dir>/*`).
// null for a worker that is not in a home folder.
function hygieneDirs(w) {
  if (!isHome(w)) return null;
  const d = dirsOf(w);
  return [...d.trees, ...d.add_dirs, ...d.add_dirs.map((x) => `${fwd(x).replace(/[/]+$/, '')}/*`)];
}

module.exports = { plan, admit, hygieneDirs, make, isHome, treeOf, gitDirOf, dirsOf, ownTree, parentOf, FILE };
