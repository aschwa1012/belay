'use strict';
// coder-tree.cjs — the folder a pass-mode worker is started in, and which instruction files load there. A Claude Code worker on the user's own
// setup that has a task in a tree of its own is started IN that tree, so Claude Code itself loads the tree's CLAUDE.md, rules, settings, hooks,
// servers and skills. It stays there: a later task in another tree is worked by absolute path (the folder that holds the trees is added, home.cjs),
// and a restart, whenever one happens, starts in the tree of the task it has then. Its row still names its home folder, which every rule on
// leases and merges reads; the folder the process really runs in is `w.startDir`, decided here before every launch from the store.
// A reviewer, a worker launched on a review task, a locked worker and Codex start where they always did: a reviewer never starts in the tree it judges.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HM = require('./home.cjs');

const fwd = (p) => String(p).replace(/\\/g, '/');
const same = (a, b) => fwd(path.resolve(a)).toLowerCase() === fwd(path.resolve(b)).toLowerCase();

// Claude Code loads this worker's instruction files itself: pass mode on the default setting sources (not a reviewer, not on a review task).
const loadsOwn = (w) => !!w && w.substrate === 'claude-code' && w.surfaceMode === 'pass' && !w.surfaceUser;
// A worker started in its task's tree, whatever it is doing now: what its task text says about the folder (tree-line.cjs).
const goesToTree = (w) => !!w && w.substrate === 'claude-code' && w.surfaceMode === 'pass' && w.agentType !== 'reviewer';
const cwdOf = (w) => w.startDir || w.worktree;
const NO_COPY = Object.freeze({ path: null, reason: 'worker_surface is pass: Claude Code loads the instruction files itself' });

// The task's live tree record ({ path, repo }), or null: a review task has none of its own.
const treeRec = (task) => (HM.ownTree(task) ? task.worktree : null);

// A folder that can be worked in: it is there and holds something (a removal under a live session leaves an empty folder behind).
function usable(dir) {
  try { return fs.readdirSync(dir).length > 0; } catch { return false; }
}

// The project's place inside its repository ('' when it is the repository's top, or is not in it): a plain session starts in the project folder, so a
// worker starts in the same subfolder of its tree.
function subfolder(repo, project) {
  if (!repo || !project) return '';
  const rel = fwd(path.relative(path.resolve(repo), path.resolve(project)));
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? '' : rel;
}

// Where the next process starts: { dir, tree, repo }. In the tree of `taskId`, the task the start was asked for; in its home folder when there is no such tree, or
// it is gone: never in a tree it worked in before, which may be another worker's now.
async function place(w, core, taskId, project = null) {
  const home = { dir: w.worktree, tree: null, repo: null };
  if (!HM.isHome(w) || !loadsOwn(w) || !taskId) return home;
  let rec = null;
  try { rec = treeRec(await core.task.get({ task_id: taskId })); } catch { return home; }
  if (!rec || !usable(rec.path)) return home;
  const tree = fwd(path.resolve(rec.path)); const sub = subfolder(rec.repo, project);
  return { dir: sub && usable(`${tree}/${sub}`) ? `${tree}/${sub}` : tree, tree, repo: rec.repo || null };
}

// Before every launch, and before its bind is opened (a rewrite of mcp.json after that would drop the bind): the mode follows the worker's
// current type and task, the folder follows its task, and the launch files are written again when either changed. null (nothing to await)
// for a launch no pass setting can touch.
function prepare(w, { defaults, core, runId, dataDir, project, writeFilesFor }) {
  const taskId = w.taskId; // read once, now: an assignment can change the record's task while the store is asked
  const mode = require('./pass-argv.cjs').refresh(w, { defaults, core });
  if (!mode) return null;
  return mode.then(async (changed) => {
    const at = await place(w, core, taskId, project);
    const moved = !same(at.dir, cwdOf(w));
    w.startDir = at.dir; w.startTree = at.tree; w.startRepo = at.repo;
    if (at.tree) w.workTree = at.tree;
    w.startFiles = loadsOwn(w) && HM.isHome(w) ? instructionFiles(at.tree, at.dir) : null;
    if (loadsOwn(w)) { w.instructions = NO_COPY; w.instructionsTrusted = false; } // a later review takes the copy again
    else if (w.surfaceUser && !w.instructionsTrusted && w.agentType !== 'reviewer') { // a coder relaunched on a review: the project's file from the trusted source, as a reviewer's spawn takes it
      w.instructions = await require('./trusted-instructions.cjs').snapshotFor({ core, worktree: w.worktree, dir: w.dir, agentType: w.agentType, taskId, dataDir, runId });
      w.instructionsTrusted = true;
    }
    if (changed || moved) writeFilesFor(w);
  });
}

// ---- the instruction files of a tree, against the ones the worker started with

const RULES_MAX = 200; // rule files looked at in one folder
// { '<path in the tree>': hash } of the files Claude Code loads at a start in `dir`: those of the tree's top, and of the project's subfolder of it.
function instructionFiles(tree, dir) {
  const out = {};
  if (!tree) return out;
  const add = (f) => { try { out[fwd(path.relative(tree, f))] = crypto.createHash('sha256').update(fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')).digest('hex'); } catch { /* not there */ } };
  for (const d of same(tree, dir) ? [tree] : [tree, dir]) {
    for (const n of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/CLAUDE.md']) add(`${d}/${n}`);
    let rules = [];
    try { rules = fs.readdirSync(`${d}/.claude/rules`, { recursive: true }); } catch { /* none */ }
    for (const r of rules.map(String).filter((n) => /\.md$/i.test(n)).slice(0, RULES_MAX)) add(`${d}/.claude/rules/${r}`);
  }
  return out;
}

// The line a live worker reads with a task in another tree, when that tree's instruction files are not the ones it started with: Claude Code loads
// them only at a start there. '' when they are the same.
function differsLine(w, task) {
  const rec = treeRec(task);
  if (!w || !w.startFiles || !rec || (w.startTree && same(rec.path, w.startTree))) return '';
  const tree = fwd(path.resolve(rec.path)); const sub = w.startTree && !same(w.startDir, w.startTree) ? fwd(path.relative(w.startTree, w.startDir)) : '';
  const here = instructionFiles(tree, sub ? `${tree}/${sub}` : tree);
  const plain = (p) => p.toLowerCase().replace(/(^|\/)\.(?=[^./])/g, '$1_dot_'); // Node's `**` stops at a name that starts with a dot, and `.claude` is one
  const left = mapExcludes(w.excludedInstructions || [], rec.repo, tree).map(plain);
  const counts = (f) => { const p = plain(`${tree}/${f}`); return !left.some((g) => g === p || path.matchesGlob(p, g)); }; // what the user left out is not to be read either
  const read = Object.keys(here).filter((f) => here[f] !== w.startFiles[f] && counts(f)); const gone = Object.keys(w.startFiles).filter((f) => !(f in here) && counts(f));
  if (!read.length && !gone.length) return '';
  const list = (a) => a.slice(0, 10).join(', ') + (a.length > 10 ? ` and ${a.length - 10} more` : '');
  return `\n\nThis tree's instructions differ from the ones you started with.${read.length ? ` Read these in ${tree} first, they apply to this task: ${list(read)}.` : ''}${gone.length ? ` Not in this tree, so not for this task: ${list(gone)}.` : ''}`;
}

// ---- what is left out

// The user's excluded instruction files as this launch needs them: a path inside the project does not match the same file in a task's tree, so
// it is named there too.
function mapExcludes(list, repo, tree) {
  if (!repo || !tree) return list;
  const top = `${fwd(repo).replace(/\/+$/, '')}/`;
  return list.flatMap((p) => (p.toLowerCase().startsWith(top.toLowerCase()) ? [p, `${tree}/${p.slice(top.length)}`] : [p]));
}

// What belay itself excludes for a worker that loads its own files: the instruction files put directly in belay's `<project>.worktrees` folder, which is
// above every tree, so one written there by one worker would reach all the others.
const treesFolderExcludes = (w) => HM.dirsOf(w).add_dirs.filter((d) => /\.worktrees$/i.test(d))
  .flatMap((d) => [`${d}/CLAUDE.md`, `${d}/CLAUDE.local.md`, `${d}/.claude/CLAUDE.md`, `${d}/.claude/rules/**`]);

// The `claudeMdExcludes` of a pass worker's settings file. `hygiene`: the list a locked launch gets.
function excludes(w, hygiene, user) {
  w.excludedInstructions = user; // differsLine
  if (loadsOwn(w)) return [...treesFolderExcludes(w), ...mapExcludes(user, w.startRepo, w.startTree)];
  // A reviewer: everything a locked launch excludes, but for the user's own config folder, whose files its `user` source loads.
  const cfg = `${require('./worker-surface.cjs').configDir({ home: os.homedir(), env: process.env })}/`.toLowerCase();
  return [...hygiene.filter((p) => !p.toLowerCase().startsWith(cfg)), ...user];
}

module.exports = { loadsOwn, goesToTree, cwdOf, place, prepare, excludes, mapExcludes, differsLine, NO_COPY };
