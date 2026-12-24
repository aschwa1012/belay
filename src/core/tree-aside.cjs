'use strict';
// tree-aside.cjs — a tree is removed under a private name. git deletes by path, for seconds in an installed tree; a program that
// replaces a folder of the tree with a link meanwhile (npm link does) would have git delete what the link leads to. So the tree is
// renamed first, to a name beside it that no other program knows, and is searched and deleted there. Windows refuses the rename while
// a program works in the tree, and the removal is then refused with everything in place.
// The rows keep the tree's own path. The private name carries a hash of that path, so a removal that was cut is found again.

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { err } = require('./errors.cjs');
const G = require('./git.cjs');

const TRIES = 5, TRY_GAP_MS = 200; // a program that has just ended, or a virus scan, holds a file for a moment
const C = { env: { LC_ALL: 'C' } }; // git's refusals are told apart by their English text
const dirOf = (p) => G.fwd(path.dirname(p));
const prefixOf = (treePath) => `.rm-${createHash('sha1').update(G.fwd(treePath).toLowerCase()).digest('hex').slice(0, 8)}-`;
const isAside = (p) => /^\.rm-[0-9a-f]{8}-[0-9a-f]{8}$/.test(path.basename(p));
const isAsideOf = (p, treePath) => isAside(p) && path.basename(p).startsWith(prefixOf(treePath));
// By name alone: it is unique, and git may spell the folder above it another way.
const listed = async (repo, at) => (await G.worktrees(repo)).some((x) => path.basename(x.path) === path.basename(at));

// Where a cut removal left the tree recorded at rec.path, or null. git's list names it, except when the cut fell between git's rename
// and its record of it: then the folder is found on disk, still holding its .git file.
async function find(rec) {
  let list = [];
  try { list = await G.worktrees(rec.repo); } catch { /* the caller's own reading of the list reports it */ }
  const there = fs.existsSync(rec.path);
  if (there && list.some((x) => G.samePath(x.path, rec.path))) return null;
  const hit = list.find((x) => isAsideOf(x.path, rec.path));
  if (hit) return hit.path;
  if (there) return null;
  let names = [];
  try { names = fs.readdirSync(dirOf(rec.path)); } catch { /* no folder: nothing left */ }
  const name = names.find((n) => isAsideOf(path.join(dirOf(rec.path), n), rec.path) && fs.existsSync(path.join(dirOf(rec.path), n, '.git')));
  return name ? `${dirOf(rec.path)}/${name}` : null;
}

// Where a recorded tree is, for the clean-up's judgement: {} at its own path, { cut: <private path> }, or { reason } when it is nowhere.
async function placeOf(rec) {
  const there = fs.existsSync(rec.path);
  if (there && (await G.worktrees(rec.repo)).some((x) => G.samePath(x.path, rec.path))) return {};
  const cut = await find(rec);
  return cut ? { cut } : { reason: there ? 'not_listed' : 'already_gone' };
}

// Whether git still lists the tree, at its own path or its private one; null when git cannot say.
const stillListed = (repo, treePath) => G.worktrees(repo).then((l) => l.some((x) => G.samePath(x.path, treePath) || isAsideOf(x.path, treePath))).catch(() => null);

// belay's own rename, for what `git worktree move` does not take (a tree with submodules): git is then told the new place.
async function rename(repo, from, to) {
  fs.renameSync(from, to);
  const r = await G.run(repo, ['worktree', 'repair', to]);
  if (await listed(repo, to)) return;
  fs.renameSync(to, from);
  throw G.failure(r, `git did not take the new name of ${from}`);
}

const inUse = (rec, what, why) => err('E_PRECONDITION', `${what}'s worktree ${rec.path} is in use: a program works in it or has a file of it open, so it could not be renamed for its removal (${why}). Nothing was removed; end that program (a terminal, an editor, a dev server), then repeat the removal`, { in_use: true, path: rec.path });

// Gives the tree its private name and returns it, or refuses with everything in place.
async function park(rec, what, force) {
  const at = `${dirOf(rec.path)}/${prefixOf(rec.path)}${randomBytes(4).toString('hex')}`;
  for (let n = 1; ; n++) {
    const r = await G.run(rec.repo, ['worktree', 'move', '--', rec.path, at], C);
    if (r.ok) return at;
    let held = /failed to move/.test(r.stderr) ? r.stderr.split('\n')[0].replace(/^.*': /, '') : null;
    if (/submodules/.test(r.stderr) && force) { // git removes such a tree only with force, and moves it never
      try { await rename(rec.repo, rec.path, at); return at; } catch (e) { if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; held = e.code; }
    }
    if (!held) throw G.failure(r, `${what}'s worktree could not be renamed for its removal, so nothing was removed`); // a locked tree, submodules without force
    if (n === TRIES) throw inUse(rec, what, held);
    await new Promise((res) => setTimeout(res, TRY_GAP_MS));
  }
}

// Whether git began to delete the tree at `at`: its .git file, one of the first things git takes, is gone. git begins only after its
// own check for uncommitted files, or with force, so such a tree is finished and never put back. No other sign counts: a missing
// tracked file can be a person's own change, so a tree that still has its .git file is judged as any other tree is.
const begun = (at) => !fs.existsSync(path.join(at, '.git'));

// The folder a clean-up reads for uncommitted work: the tree's own, or in a dry run the private one of a cut removal. Null when there
// is nothing to read: git had begun to delete it, or the removal about to come puts it back and judges it.
const judgedAt = (rec, cut, dryRun) => { if (!cut) return rec.path; return dryRun && !begun(cut) ? cut : null; };

// Puts the tree back under its own name; false when it could not (something is there now, or holds it).
async function back(rec, at) {
  if (fs.existsSync(rec.path)) return false;
  if ((await G.run(rec.repo, ['worktree', 'move', '--', at, rec.path], C)).ok) return true;
  try { await rename(rec.repo, at, rec.path); return true; } catch { return false; }
}

// An error met while the tree had its private name: the tree gets its own name back and the error speaks of that one. A tree that
// cannot go back, or that git began to delete, stays, and the error says where and what finishes it.
async function undo(rec, at, e) {
  if (!begun(at) && await back(rec, at)) {
    const own = (s) => s.split(at).join(rec.path);
    e.message = own(e.message);
    if (e.detail) e.detail = JSON.parse(own(JSON.stringify(e.detail)));
    return e;
  }
  e.message = `${e.message}. The tree is at ${at} now, the name belay gave it for its removal; ${begun(at) ? 'git had begun to delete it: repeat the removal to finish it' : `it could not be put back at ${rec.path}: clear what is there, or end the program that holds the tree, then repeat the removal`}`;
  e.detail = { ...(e.detail || {}), tree_at: at };
  return e;
}

module.exports = { find, placeOf, stillListed, park, begun, judgedAt, back, undo, listed, isAside, isAsideOf };
