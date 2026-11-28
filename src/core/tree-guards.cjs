'use strict';
// tree-guards.cjs — the guards a worktree removal takes before git is asked (ADR 0065 amendment 3): the pin that keeps a removed
// tree's head, the comparison of a worker's directory with a tree by real path, and the walk for links that stops on an error.
// Shared by every removal through removeTree (the run's close, the prune, `belay worktree remove`, the integration's removal).

const fs = require('node:fs');
const path = require('node:path');
const { err } = require('./errors.cjs');
const G = require('./git.cjs');
const { NO_HOOKS } = require('./git-safe.cjs');

const same = (a, b) => G.samePath(a, b);
const below = (p, dir) => { const a = G.fwd(p).replace(/\/+$/, ''), b = G.fwd(dir).replace(/\/+$/, ''); return same(a, b) || same(a.slice(0, b.length + 1), `${b}/`); };
const real = (p) => { try { return G.fwd(fs.realpathSync.native(p)); } catch { return null; } };

// The nearest ancestor of `p` that exists, resolved; null when none does.
function nearestReal(p) {
  let cur = path.resolve(p);
  for (;;) {
    const r = real(cur);
    if (r) return r;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

// Whether a worker's recorded directory is `dir` or under it, by the recorded spelling or by real path (an 8.3 name, a junction, a
// subst drive, a `//?/` prefix or a trailing dot is another spelling of the same place). A directory that cannot be resolved (it was
// deleted) counts as possibly in the tree only when `runLive` says its run is live and its nearest existing ancestor resolves to the
// tree or under it: { match, unresolved }.
function workerInTree(cwd, dir, runLive) {
  if (below(cwd, dir)) return { match: true, unresolved: false };
  const rd = real(dir);
  if (!rd) return { match: false, unresolved: false };
  const rw = real(cwd);
  if (rw) return { match: below(rw, rd), unresolved: false };
  if (!(typeof runLive === 'function' ? runLive() : runLive)) return { match: false, unresolved: false };
  const anc = nearestReal(cwd);
  return anc && below(anc, rd) ? { match: true, unresolved: true } : { match: false, unresolved: false };
}

// The reads strayLinks makes, behind one object so a test can count them (tests/core/tree-guards-walk.test.cjs).
const io = { readdirSync: (...a) => fs.readdirSync(...a), lstatSync: (...a) => fs.lstatSync(...a) };

const walkFailed = (p, e) => err('E_PRECONDITION', `${G.fwd(p)} could not be read (${e.code || e.message}), so belay cannot tell whether it holds a link; nothing was removed`, { walk_failed: true, path: G.fwd(p), error: e.code || e.message });
const knownSet = (recorded) => new Set((recorded || []).map((j) => G.fwd(j.path).toLowerCase()));

// Every link in `root` that is not in `recorded`, found by lstat and never followed. A directory or entry that cannot be read is an
// error, not a gap: a link in it would stop git removing the tree, or be followed (19-S5-3). A path that vanished meanwhile is not.
// The result carries `listing` (not enumerable): each directory walked, and each name it held with whether the walk went into it.
function strayLinks(root, recorded, into) {
  const known = knownSet(recorded);
  const found = [], stack = [root], listing = into || new Map();
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = io.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') continue; throw walkFailed(dir, e); }
    const names = new Map(); // name -> true when this walk went into it as a directory
    listing.set(dir, names);
    for (const d of entries) {
      const p = G.fwd(path.join(dir, d.name));
      let st;
      try { st = io.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') continue; throw walkFailed(p, e); }
      if (st.isSymbolicLink()) { names.set(d.name, false); if (!known.has(p.toLowerCase())) found.push({ path: p }); continue; }
      const into = st.isDirectory() && d.name !== '.git';
      names.set(d.name, into);
      if (into) stack.push(p);
    }
  }
  Object.defineProperty(found, 'listing', { value: listing });
  return found;
}

// The check just before git, in place of a second full walk: re-read each directory the first walk listed (names and entry types;
// what it already saw and is unchanged is not lstat-ed) and look only at what is new. An entry whose type is now a link is a stray link (a directory
// swapped for a junction shows in the entry type); a new name is lstat-ed, and a new directory is walked in full, since it was
// never read. Anything unreadable refuses, as in the first walk. `first` is the first walk's result.
function lateLinks(root, recorded, first) {
  const known = knownSet(recorded), seen = first.listing, found = [], fresh = [], links = []; // links: every entry met that is a link, recorded or not
  for (const [dir, names] of seen) {
    if (links.some((l) => below(dir, l))) continue; // a seen directory now a link (a recorded junction included), or under one: its target is outside the tree and is never read
    let entries;
    try { entries = io.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw walkFailed(dir, e); } // gone, or now a file: nothing in it to be a link
    for (const d of entries) {
      const p = G.fwd(path.join(dir, d.name));
      // A name the first walk went into as a directory is read again through its own listing. Any other entry (a new name, or a seen
      // file or link now made a real directory, as an install re-making node_modules does) is checked, and a directory is walked in full.
      if (d.isSymbolicLink()) links.push(p);
      if (names.get(d.name) === true && !d.isSymbolicLink()) continue;
      if (names.has(d.name) && !d.isSymbolicLink() && !d.isDirectory()) continue;
      let st;
      try { st = io.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') continue; throw walkFailed(p, e); }
      if (st.isSymbolicLink()) { links.push(p); if (!known.has(p.toLowerCase())) found.push({ path: p }); } else if (st.isDirectory() && d.name !== '.git') fresh.push(p);
    }
  }
  for (const dir of fresh) found.push(...strayLinks(dir, recorded));
  return found;
}

// Writes refs/belay/kept/<owner>/<sha12> at the tree's HEAD, so removing the tree (which deletes its own HEAD, index and reflog)
// leaves the commits named by a ref. `git update-ref <ref> <sha> ""` creates the ref only if it does not exist, in SHA-1 and SHA-256
// repositories alike; one that exists at the same sha (the name carries the sha) counts as pinned. The ref is read back. Throws
// E_GIT with detail.pin_failed when the head cannot be read or the ref cannot be written, naming the remedy.
async function pinHead(rec, owner) {
  const fail = (why) => err('E_GIT', `the head of ${rec.path} could not be pinned (${why}), so the tree was not removed; copy out what you want from it and delete it by hand, then run belay worktree remove <task-id> to record the removal`, { pin_failed: true, path: rec.path, owner, reason: why });
  const h = await G.run(rec.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const sha = h.ok ? h.stdout.trim() : '';
  if (!sha) throw fail('HEAD names no commit: unborn or unreadable');
  const ref = `refs/belay/kept/${owner}/${sha.slice(0, 12)}`;
  const ok = await G.run(rec.repo, ['check-ref-format', ref]);
  if (!ok.ok) throw fail(`${ref} is not a valid ref name`);
  // hooks off, as every belay git read has them (a reference-transaction hook is the repository's code): a rejecting hook cannot make a pin fail
  const w = await G.run(rec.repo, ['-c', `core.hooksPath=${NO_HOOKS}`, 'update-ref', ref, sha, '']);
  const back = await G.run(rec.repo, ['rev-parse', '--verify', '--quiet', ref]);
  if (!back.ok || back.stdout.trim() !== sha) throw fail(w.ok ? `${ref} reads back as another value` : `git update-ref: ${(w.stderr || '').split('\n')[0]}`);
  return { ref, sha };
}

module.exports = { workerInTree, strayLinks, lateLinks, io, pinHead, below, real };
