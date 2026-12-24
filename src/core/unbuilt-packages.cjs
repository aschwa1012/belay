'use strict';
// unbuilt-packages.cjs — the workspace packages that do not load in a new tree until they are built there: the entry file their
// package.json names is git-ignored build output, and git carries none into a tree. Found while the links of node_modules are made
// (tree-modules-copy.cjs), kept in the tree's record, said once to the orchestrator and in the text of a worker of the tree.

const fs = require('node:fs');
const path = require('node:path');

const CONDITIONS = new Set(['node', 'import', 'require', 'module-sync', 'default']);
const NAMED = 5, MAX = 200; // packages named in a line; packages looked at

// The file Node loads for the package itself, as package.json says it; null when it names none.
function entryOf(pkg) {
  const pick = (e) => {
    if (typeof e === 'string') return e;
    if (!e || typeof e !== 'object') return null;
    if (e['.'] !== undefined) return pick(e['.']);
    for (const [k, v] of Object.entries(e)) if (Array.isArray(e) || CONDITIONS.has(k)) { const hit = pick(v); if (hit) return hit; }
    return null;
  };
  return pkg.exports !== undefined ? pick(pkg.exports) : typeof pkg.main === 'string' && pkg.main ? pkg.main : null;
}

const isFile = (p) => { const st = fs.statSync(p, { throwIfNoEntry: false }); return !!st && st.isFile(); };
const missing = (tree, u) => { const p = path.join(tree, u.dir, u.entry); return ![p, `${p}.js`, `${p}.json`, path.join(p, 'index.js')].some(isFile); };

// { name, dir, entry } when the package in <tree>/<dir> names an entry file the tree does not have, else null.
function look(tree, dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(tree, dir, 'package.json'), 'utf8')), entry = entryOf(pkg);
    const u = entry ? { name: String(pkg.name || dir), dir: dir.split(path.sep).join('/'), entry } : null;
    return u && missing(tree, u) ? u : null;
  } catch { return null; }
}

// Those of `list` whose entry file git ignores: one that git tracks and the commit lacks is no build output.
async function ignored(tree, list) {
  const at = (u) => path.posix.join(u.dir, u.entry, path.extname(u.entry) ? '' : 'index.js');
  const some = list.slice(0, MAX);
  if (!some.length) return [];
  const r = await require('./git.cjs').run(tree, ['-c', 'core.quotePath=false', 'check-ignore', '--', ...some.map(at)]);
  const hit = new Set(r.ok ? r.stdout.split(/\r?\n/) : []);
  return some.filter((u) => hit.has(at(u)));
}

const names = (list) => { const all = [...new Set(list.map((u) => u.name))]; return all.slice(0, NAMED).join(', ') + (all.length > NAMED ? ` and ${all.length - NAMED} more` : ''); };
const of = (wt) => (wt && !wt.removed_at ? (wt.copied || []).flatMap((c) => c.unbuilt || []) : []);

// For the orchestrator, in the answer that makes the tree; null when there is nothing to say.
function orchestratorLine(worktrees) {
  const list = worktrees.flatMap(of);
  return list.length ? `these workspace packages do not load in a new tree until they are built there, because git ignores their build output: ${names(list)}. Make the build the first command of the checks and of merge_checks, for example npm run build --workspaces --if-present` : null;
}

// For a worker of the tree: only the packages still not built there.
function workerLine(wt) {
  const list = of(wt).filter((u) => missing(wt.path, u));
  return list.length ? `\n\nThese workspace packages are not built in this task's tree, because git ignores their build output: ${names(list)}. Build them there before you run anything that imports them.` : '';
}

module.exports = { look, ignored, orchestratorLine, workerLine };
