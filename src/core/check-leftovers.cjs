'use strict';
// check-leftovers.cjs — what a merge's checks leave in the integration tree. A build that writes dist/ or a test that rewrites a
// snapshot would leave the tree dirty, and belay merges only into a clean tree, so every later merge of the run would be refused. So in a
// tree belay made, that was clean before the checks, belay puts back exactly what git status lists after them: an untracked file is
// deleted, a tracked one is restored from HEAD. Ignored files are never looked at.
//
// Nothing is touched when the tree is not belay's, a worker is in it, HEAD moved, or a merge or rebase is under way. And nothing is ever
// written or deleted through a link: git on Windows takes a junction for a plain folder and lists what it leads to, so each path is walked
// from the top of the tree first, and a link on the way is removed as itself. What is a folder of its own (a nested repository, a
// submodule) stays and is named.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const G = require('./git.cjs');
const rows = require('./rows.cjs');
const { NO_HOOKS } = require('./git-safe.cjs');

const QUIET = [...NO_HOOKS, '-c', 'hook.post-checkout.enabled=false', '-c', 'submodule.recurse=false']; // for git restore: no hook, and a user's submodule.recurse=true would open submodules this tree does not have
const PATHS_MAX = 20; // paths named in the record
const PASSES = 8; // each .gitignore put back and each link removed can show other paths; one pass is the ordinary case
const UNDER_WAY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];

const lstat = (p) => fs.promises.lstat(p).catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });

// [{ path, untracked, staged, added (a new file, staged) }] for every path git status lists. Without rename detection each entry is one path.
async function entriesOf(tree) {
  const out = await G.must(tree, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], 'the status after the checks could not be read');
  return out.split('\0').filter(Boolean).map((e) => ({ path: e.slice(3), untracked: e.startsWith('??'), staged: !/^[ ?]/.test(e), added: e[0] === 'A' }));
}

// Makes the folders above `rel` safe to act in: true when each is a real folder of the tree, or missing (git makes it again). A link among
// them is removed, itself and not what it leads to: the tree was clean before the checks, so a listed path that leads through one means that a
// check made it. A file in a folder's place: false. lstat calls a junction a link, never a folder.
async function ownFolders(tree, rel) {
  let at = tree;
  for (const part of rel.split('/').slice(0, -1)) {
    at = path.join(at, part);
    const st = await lstat(at);
    if (!st) return true;
    if (st.isSymbolicLink()) { await fs.promises.unlink(at); return true; }
    if (!st.isDirectory()) return false;
  }
  return true;
}

// Deletes the entry at `rel` when it is a file or a link, and the folders that are empty without it.
async function unlink(tree, rel) {
  if (rel.endsWith('/') || !(await ownFolders(tree, rel))) return; // git names a nested repository with a trailing slash
  const p = path.join(tree, rel), st = await lstat(p);
  if (!st || st.isDirectory()) return;
  await fs.promises.unlink(p);
  for (let dir = path.dirname(p); path.relative(tree, dir); dir = path.dirname(dir)) {
    try { await fs.promises.rmdir(dir); } catch { break; } // it holds something
  }
}

// Restores tracked paths from HEAD, in the index and on disk, with no hook. What stands in a path's place is judged first: a link is
// removed as itself, and a folder is left alone, since git would empty it, through a junction inside it too. Whether git did it is read
// from the next status, not from its exit.
async function restore(tree, rels) {
  const names = [];
  for (const rel of rels) {
    if (!(await ownFolders(tree, rel))) continue;
    const st = await lstat(path.join(tree, rel));
    if (st && st.isDirectory()) continue;
    if (st && st.isSymbolicLink()) await fs.promises.unlink(path.join(tree, rel));
    names.push(rel);
  }
  if (!names.length) return;
  const list = path.join(os.tmpdir(), `belay-leftovers-${process.pid}-${rows.newId()}.txt`);
  try {
    fs.writeFileSync(list, names.join('\0'));
    await G.run(tree, ['--literal-pathspecs', ...QUIET, 'restore', '--source=HEAD', '--staged', '--worktree', `--pathspec-from-file=${list}`, '--pathspec-file-nul']);
  } finally { fs.rmSync(list, { force: true }); }
}

// Why the tree is left as the checks left it, or null.
async function handsOff(E, tree, into, head) {
  if (!rows.currentAll(E.store, 'integration').some((r) => r.created_worktree && !r.removed_at && r.worktree && G.samePath(r.worktree, tree))) return 'belay did not make this tree';
  const w = require('./methods-worktree.cjs').liveWorkerIn(E, tree);
  if (w) return `worker ${w.id} works in this tree`;
  const at = (await G.must(tree, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], 'HEAD after the checks could not be read')).trim().split(/\r?\n/);
  if (at[0] !== head || at[1] !== `refs/heads/${into}`) return 'a check moved HEAD';
  const dir = path.resolve(tree, (await G.must(tree, ['rev-parse', '--git-dir'], 'the git folder of the tree could not be read')).trim());
  return UNDER_WAY.some((n) => fs.existsSync(path.join(dir, n))) ? 'a check left a merge or a rebase under way' : null;
}

// The .gitignore files to put back before anything else is judged, [] when none is left. While one that a check changed or made is in force, git can list
// files that were there before the checks, ignored, as untracked, and the .gitignore files of the packages in node_modules among them. The tracked ones go
// first. Then a new one, but only one with no other new one in a folder above it: a .gitignore acts on its own folder and below, so nothing can have brought that one to light.
function firstIgnores(left) {
  const all = left.filter((e) => path.posix.basename(e.path) === '.gitignore'), tracked = all.filter((e) => !e.untracked);
  if (tracked.length) return tracked;
  const dirOf = (e) => e.path.slice(0, -'.gitignore'.length); // '' at the top, else with its slash
  return all.filter((e) => !all.some((o) => o !== e && dirOf(e).startsWith(dirOf(o))));
}

// Called after the checks of a merge, in a tree that was clean before them. -> null when they left nothing, else
// { count, paths (at most 20), kept?: [paths still there], why? }. Never throws: what cannot be put back is named, and the next merge says so.
async function tidy(E, tree, into, head) {
  const seen = new Set();
  let left = [];
  try {
    left = await entriesOf(tree);
    if (!left.length) return null;
    let why = await handsOff(E, tree, into, head);
    if (!why && left.some((e) => e.staged)) { // the index alone first: a file a check staged reads as tracked, also one git ignores (`git add -A` after a changed .gitignore)
      await G.run(tree, [...QUIET, 'restore', '--source=HEAD', '--staged', '--', '.']);
      left = await entriesOf(tree);
      if (left.some((e) => e.staged)) why = 'what a check staged could not be taken back';
    }
    for (let n = 0; !why && left.length && n < PASSES; n++) {
      const ignores = firstIgnores(left), now = ignores.length ? ignores : left;
      now.forEach((e) => seen.add(e.path)); // not the rest of `left` while a .gitignore is still to be put back: it can name files the checks never touched
      for (const e of now.filter((x) => x.untracked)) await unlink(tree, e.path).catch(() => {}); // still listed below when it could not be deleted
      await restore(tree, now.filter((x) => !x.untracked).map((x) => x.path));
      left = await entriesOf(tree);
      if (ignores.some((i) => left.some((e) => e.path === i.path))) why = 'a .gitignore that a check changed could not be put back';
    }
    left.forEach((e) => seen.add(e.path));
    if (!seen.size) return null; // only the index had changed
    return record(seen, left.map((e) => e.path), why || 'they could not be deleted or restored');
  } catch (e) {
    left.forEach((x) => seen.add(x.path));
    return left.length ? record(seen, left.map((x) => x.path), e.message) : null; // nothing could be listed: the next merge reads the tree itself
  }
}
const record = (seen, kept, why) => ({ count: seen.size, paths: [...seen].slice(0, PATHS_MAX), ...(kept.length ? { kept: kept.slice(0, PATHS_MAX), why } : {}) });

// The record of a row: it stands on the last check that ran, so it needs no column. -> { check_leftovers } or {}.
const ofRow = (r) => { const c = (r.checks || []).find((x) => x && x.left_files); return c ? { check_leftovers: c.left_files } : {}; };
function put(checks, left) {
  const ran = (checks || []).filter((c) => !c.reused_from && !c.not_run);
  if (left && ran.length) ran[ran.length - 1].left_files = left;
}

// For the refusal of a merge into a dirty tree: the newest integration whose checks left one of `dirty` there, or ''.
function leftBy(E, tree, dirty) {
  const by = rows.currentAll(E.store, 'integration').filter((r) => r.worktree && G.samePath(r.worktree, tree)).sort((a, b) => b.seq - a.seq)
    .find((r) => { const l = ofRow(r).check_leftovers; return l && l.kept && l.kept.some((p) => dirty.includes(p)); });
  if (!by) return '';
  const { kept, why } = ofRow(by).check_leftovers;
  return `; the checks of integration ${by.id} left them (${kept.slice(0, 5).join(', ')}), and belay did not remove them: ${why}`;
}

// For the same refusal, when the last integration in the tree was cut short with its process: '' or how to get out. Cut in a git merge, the merge is still
// open there; cut later, in its checks, there is none to abort and the files are what the checks left.
async function cutHere(E, tree) {
  const here = rows.currentAll(E.store, 'integration').filter((r) => r.worktree && G.samePath(r.worktree, tree)).sort((a, b) => b.seq - a.seq), last = here[0];
  if (!last || last.state !== 'abandoned') return '';
  const maker = here.find((r) => r.created_worktree && !r.removed_at); // belay removes the tree only by the merge that made it; none: the user's own tree, and no removal is named
  const remove = maker ? `, or remove the worktree (belay worktree remove --integration ${maker.id} --force; what was merged stays on the branch)` : '';
  return (await G.run(tree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok
    ? `; integration ${last.id} was abandoned mid-merge here: run git merge --abort in ${tree}${remove}`
    : `; integration ${last.id} ended here before its result was recorded, and its checks may have left them. Look first, then undo them (delete a new file; put a changed or staged one back with git restore --staged --worktree <file>)${remove}`;
}

module.exports = { entriesOf, tidy, put, ofRow, leftBy, cutHere };
