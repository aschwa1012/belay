'use strict';
// review-tree.cjs — ADR 0054 amendment 1: did the reviewer change the tree it judged? A reviewer has Edit, Write and Bash,
// and its probes belong in its scratch folder outside the tree. So belay snapshots the reviewer's worktree when the review lease is granted (task.assign), keeps
// the snapshot on the lease row (`tree`), snapshots it again when the reviewer hands back (lease.release with a result), and
// stores the comparison in the hand-back (`handoff.tree`). Only what changed between the two is flagged: the coder's
// uncommitted leftovers, a commit made before the grant, and anything after the hand-back (a fixer starting) are not the
// reviewer's. A snapshot is HEAD and, for each path git status lists, its status code, size and modification time, so a
// further edit to a file that was already dirty is seen. It flags; it never fails the verdict. Never throws.
// Every git call goes through git-safe.cjs (no program from the repository's config runs). Loaded lazily by the two
// write paths, assign and release.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeGit, prepare } = require('./git-safe.cjs');
const rows = require('./rows.cjs');

const GIT_BOUND_MS = 15000;
const ENTRIES_MAX = 100; // kept by name on the lease row; past it only the count and the hash are kept
const PATHS_MAX = 20; // changed paths named in the hand-back
const LIST_TAIL = 1024 * 1024;
const HASH_BUDGET_MS = 30000; // all the hashing of one snapshot, the batch and its one-by-one retries together
const FLAGS_TAIL =16 * 1024 * 1024; // every tracked path is listed once, to find the flagged ones
const FLAGGED_MAX = 20; // flagged paths named in a snapshot

// ONE deadline for a whole review snapshot, at the grant and at the hand-back alike: the listing, the hashing, the clean proof, the flag and stash reads and
// every other tree of a review over several. It is well inside the 30 s the client waits for task.assign and lease.release (call-limits.cjs), so the row is
// written before the client gives up. Each git call gets the lesser of its own bound and what is left; a call not reached in time is not made and reads as a
// timeout, so what it would have read is unread, which is an author. `now` is the test seam for the clock.
const SNAPSHOT_BUDGET_MS = 20000;
const deadlineOf = (now) => { const clock = typeof now === 'function' ? now : Date.now; return { at: clock() + SNAPSHOT_BUDGET_MS, now: clock }; };
const leftOf = (dl) => (dl ? Math.min(GIT_BOUND_MS, dl.at - dl.now()) : GIT_BOUND_MS);
const git = (dl, args, worktree, opts) => {
  const bound = leftOf(dl);
  return bound <= 0 ? Promise.resolve({ executable: true, exit_code: null, timed_out: true, stdout: '', stderr: 'the snapshot deadline passed' }) : safeGit(args, String(worktree), bound, opts);
};

const isReview = (task) => !!(task && task.acceptance && task.acceptance.verdict === true);

function signature(worktree, xy, rel) {
  try { const s = fs.statSync(path.join(String(worktree), rel)); return `${xy} ${s.size} ${Math.floor(s.mtimeMs)}`; } catch { return `${xy} gone`; }
}

// The content of each changed path, for a review's two snapshots (`blobs: true`): path -> the git blob id of what the file holds (hashed as git add
// would store it), 'deleted' when the file is gone, null when it cannot be read (a link, a directory, a failed hash). The reviewer's hand-back decides by
// this content, not by size and modification time (classify).
// A regular file is hashed (one batch, and one by one when the batch fails, so one unreadable file leaves only itself unread); a link by what readlink says,
// as `link:<target>` (what git stores for it); a directory (an embedded repository) is not read at all.
// The hashing of one snapshot has ONE budget, HASH_BUDGET_MS from its start (the batch and every retry together), so a stalled disk costs a bounded wait and not
// 15 s per file: a batch that TIMED OUT is not retried (the paths are unread), a batch that merely FAILED is retried file by file only while the budget lasts, and
// the files left when it is spent are unread, which is an author. `opts.now` is the test seam for the clock.
async function blobsOf(worktree, paths, prepared, opts = {}) {
  const dl = opts.deadline || null; // the whole snapshot's deadline: the hashing ends at whichever comes first
  const now = dl ? dl.now : typeof opts.now === 'function' ? opts.now : Date.now, deadline = Math.min(now() + HASH_BUDGET_MS, dl ? dl.at : Infinity);
  const out = {}, todo = [];
  for (const p of paths) {
    let st = null;
    try { st = fs.lstatSync(path.join(String(worktree), p)); } catch (e) { out[p] = e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'deleted' : null; continue; }
    if (st.isFile()) todo.push(p);
    else if (st.isSymbolicLink()) { try { out[p] = `link:${fs.readlinkSync(path.join(String(worktree), p))}`; } catch { out[p] = null; } }
    else out[p] = null;
  }
  const hashed = async (list, bound) => {
    if (bound <= 0) return { lines: null, timedOut: true }; // no time left: not read
    const r = await safeGit(['hash-object', '--', ...list], String(worktree), bound, { prepared, tail: LIST_TAIL }); // the list tail: the default one cuts the answer from 49 ids on
    const lines = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return { lines: r.executable && r.exit_code === 0 && !r.truncated && lines.length === list.length && lines.every((l) => /^[0-9a-f]{40,64}$/.test(l)) ? lines : null, timedOut: r.timed_out === true };
  };
  if (todo.length) {
    const all = await hashed(todo, Math.min(GIT_BOUND_MS, deadline - now()));
    if (all.lines) todo.forEach((p, i) => { out[p] = all.lines[i]; });
    else {
      for (const p of todo) out[p] = null; // unread unless a retry reads it
      for (const p of all.timedOut ? [] : todo) {
        const left = deadline - now();
        if (left <= 0) break; // the budget is spent: the rest stay unread
        const one = await hashed([p], Math.min(GIT_BOUND_MS, left));
        if (one.lines) out[p] = one.lines[0];
      }
    }
  }
  return out;
}

// The index's version of each changed path (`git commit` commits the index, so text staged there is in the next commit whatever the working file holds):
// path -> the entry as `<mode> <blob id>`; a conflicted path keeps every stage (`1:<mode> <blob>,2:...`) so an untouched conflict compares equal; 'absent' when
// the index has no entry; null only when the call failed.
async function indexOf(worktree, paths, prepared, dl) {
  const out = {};
  if (!paths.length) return out;
  const r = await git(dl, ['ls-files', '-s', '-z', '--', ...paths.map((p) => `:(literal)${p}`)], worktree, { prepared, tail: LIST_TAIL });
  if (!r.executable || r.exit_code !== 0 || r.truncated) { for (const p of paths) out[p] = null; return out; }
  const found = {};
  for (const e of String(r.stdout || '').split('\0')) {
    const m = /^(\d+) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/.exec(e);
    if (m) (found[m[4]] = found[m[4]] || []).push({ stage: m[3], mode: m[1], blob: m[2] }); // mode and blob, since a commit carries the mode too
  }
  for (const p of paths) {
    const l = found[p];
    out[p] = !l ? 'absent' : l.length === 1 && l[0].stage === '0' ? `${l[0].mode} ${l[0].blob}` : l.map((x) => `${x.stage}:${x.mode} ${x.blob}`).join(',');
  }
  return out;
}

// HEAD's entry for each path (`git ls-tree`): `<mode> <blob id>`, 'absent' when HEAD has none, null for every path when the call failed.
// `sha` is the commit the same snapshot read as HEAD: the proof is against that commit, not against a HEAD that moved since (which `head_moved` never saw).
async function headOf(worktree, paths, prepared, dl, sha) {
  const out = {};
  if (!paths.length) return out;
  const r = await git(dl, ['--literal-pathspecs', 'ls-tree', '-z', typeof sha === 'string' && /^[0-9a-f]{40,64}$/.test(sha) ? sha : 'HEAD', '--', ...paths], worktree, { prepared, tail: LIST_TAIL });
  if (!r.executable || r.exit_code !== 0 || r.truncated) { for (const p of paths) out[p] = null; return out; }
  const found = {};
  for (const e of String(r.stdout || '').split('\0')) { const m = /^(\d+) \w+ ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(e); if (m) found[m[3]] = `${m[1]} ${m[2]}`; }
  for (const p of paths) out[p] = found[p] || 'absent';
  return out;
}

// The tracked paths that carry an assume-unchanged or skip-worktree flag (`git ls-files -v`: a lowercase tag, or `S`), at most FLAGGED_MAX of them named; null when
// the list could not be read whole. Git does not look at such a path's working file, so `git status` cannot be trusted about it.
async function flaggedOf(worktree, prepared, dl) {
  const r = await git(dl, ['ls-files', '-v', '-z'], worktree, { prepared, tail: FLAGS_TAIL });
  if (!r.executable || r.exit_code !== 0 || r.truncated) return null;
  const out = [];
  for (const e of String(r.stdout || '').split('\0')) if (e.length > 2 && (e[0] === 'S' || (e[0] >= 'a' && e[0] <= 'z'))) out.push(e.slice(2));
  return out.slice(0, FLAGGED_MAX);
}

// The stash's commit id (`refs/stash`), 'absent' when there is none, null when it cannot be read. A stash can carry the reviewer's text out of the tree and back
// (the reviewer stashes, the builder pops); the ref is shared by every worktree of the repository, so another worker's stash makes a hand-back unread too.
async function stashOf(worktree, prepared, dl) {
  const r = await git(dl, ['rev-parse', '-q', '--verify', 'refs/stash'], worktree, { prepared });
  const sha = String(r.stdout || '').trim();
  if (r.executable && r.exit_code === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  return r.executable && r.exit_code === 1 && !sha ? 'absent' : null;
}

// The proof that a path listed at the grant and absent from the hand-back's status listing is really back to HEAD (absence from `git status` proves nothing:
// a reviewer can silence it with an exclude file, assume-unchanged, skip-worktree or a stash): its working content, its index entry and HEAD's entry, each
// read now. -> path -> `{ blob, index, head }`, each null when it could not be read.
async function cleanProof(worktree, paths, prepared, dl, sha) {
  const out = {};
  if (!paths.length) return out;
  const [blobs, index, head] = [await blobsOf(worktree, paths, prepared, { deadline: dl }), await indexOf(worktree, paths, prepared, dl), await headOf(worktree, paths, prepared, dl, sha)];
  for (const p of paths) out[p] = { blob: blobs[p], index: index[p], head: head[p] };
  return out;
}

// `{ worktree, head, count, hash, entries | null, [blobs | null, index | null], at, error }`. `blobs` (the working files) and `index` only when asked for, and null past ENTRIES_MAX paths.
async function snapshot(worktree, opts = {}) {
  const out = { worktree, head: null, count: 0, hash: null, entries: null, at: Date.now(), error: null };
  if (!worktree || !fs.existsSync(String(worktree))) return { ...out, error: `worktree ${worktree} does not exist` };
  const dl = opts.deadline || null; // the whole snapshot's deadline (a review's); none for any other caller
  const prepared = await prepare(String(worktree), Math.max(1, leftOf(dl)), process.env, { lineEndings: true, submodules: false }); // the filter overrides, read once for every read
  const h = await git(dl, ['rev-parse', 'HEAD'], worktree, { prepared });
  const sha = String(h.stdout || '').trim();
  if (h.executable && h.exit_code === 0 && /^[0-9a-f]{40,64}$/.test(sha)) out.head = sha;
  else out.error = `git rev-parse HEAD exited ${h.exit_code}: ${String(h.stderr || h.spawn_error || '').trim().slice(0, 160)}`;
  const s = await git(dl, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=all'], worktree, { tail: LIST_TAIL, prepared });
  if (!s.executable || s.exit_code !== 0 || s.truncated) {
    out.error = `${out.error ? `${out.error}; ` : ''}git status ${s.truncated ? 'listed more than belay reads' : `exited ${s.exit_code}: ${String(s.stderr || s.spawn_error || '').trim().slice(0, 160)}`}`;
    if (dl && dl.now() >= dl.at) out.deadline_hit = true;
    return out;
  }
  const sigs = [], named = [];
  const parts = String(s.stdout).split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const xy = e.slice(0, 2), rel = e.slice(3);
    sigs.push([rel, signature(worktree, xy, rel)]);
    named.push(rel);
    const moved = xy[0] === 'R' || xy[1] === 'R', copied = xy[0] === 'C' || xy[1] === 'C'; // a rename in either column (an intent-to-add path renamed in the working tree is ` R`)
    if (moved || copied) { i++; if (moved && parts[i]) named.push(parts[i]); } // the original path follows; a rename's is gone from the tree, which a hand-back sees as a deletion
  }
  sigs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  out.count = sigs.length;
  out.hash = crypto.createHash('sha256').update(JSON.stringify(sigs)).digest('hex');
  out.entries = sigs.length <= (opts.entries_max || ENTRIES_MAX) ? Object.fromEntries(sigs) : null;
  if (opts.blobs) {
    const keep = sigs.length <= ENTRIES_MAX;
    out.blobs = keep ? await blobsOf(worktree, named, prepared, { deadline: dl }) : null; out.index = keep ? await indexOf(worktree, named, prepared, dl) : null;
    out.flagged = await flaggedOf(worktree, prepared, dl);
    out.stash = await stashOf(worktree, prepared, dl);
  }
  if (dl && dl.now() >= dl.at) out.deadline_hit = true;
  return out;
}

// What the reviewer did to each path between its two snapshots, by content. A path listed at the hand-back whose content differs from what it was at the
// grant is `left` (it still differs from the committed state; `blob` is what it holds); a path listed at the grant and clean at the hand-back is `restored`
// (back to the committed state, working file and index); a path with the same working content AND the same index entry (mode, blob and every stage) in both
// is noise (the clock, the size of a rewrite) and is neither: text staged in the index and hidden by putting the working file back is still left. `unknown`
// when a snapshot kept no content (an older lease, more than ENTRIES_MAX paths), a listed path was not read at either snapshot (a failed hash, a directory,
// a failed index read) or more than PATHS_MAX paths were left: nothing is ruled out, and authorship is `unread`.
function classify(grant, now) {
  const out = { left: [], restored: [], unknown: false, kept: false }; // `kept`: both snapshots kept content, so this comparison decides authorship whatever the status signature says
  const hit = !!(grant && now && (grant.deadline_hit || now.deadline_hit)); // the snapshot's deadline ran out: a read that failed is put down to it
  const why = (c) => { out.unknown = true; if (!out.cause) out.cause = c; }; // the first cause is the one the refusal names (the hand-back's `unread_cause`)
  if (!grant || !now || !grant.blobs || !now.blobs || !grant.index || !now.index) {
    const none = !grant || !now || grant.blobs === undefined || now.blobs === undefined; // undefined: an older lease kept none; null: more than ENTRIES_MAX paths
    why(hit ? { kind: 'deadline' } : { kind: none ? 'no_content' : 'too_many' });
    return out;
  }
  out.kept = true;
  if (!Array.isArray(now.flagged)) why(hit ? { kind: 'deadline' } : { kind: 'flags_unread' }); // a flag list that could not be read
  else if (now.flagged.length) why({ kind: 'flagged', path: now.flagged[0] }); // a path git was told not to look at: status says nothing about it
  if (typeof grant.stash !== 'string' || typeof now.stash !== 'string') why(hit ? { kind: 'deadline' } : { kind: 'stash', unreadable: true }); // could not be read at either snapshot (an older grant has no stash field)
  else if (grant.stash !== now.stash) why({ kind: 'stash' }); // the stash moved
  const keys = [...new Set([...Object.keys(grant.blobs), ...Object.keys(now.blobs)])].sort();
  for (const k of keys) {
    const g = grant.blobs[k], n = now.blobs[k]; // undefined: not listed, so the committed state, in the working tree and in the index
    const gi = grant.index[k], ni = now.index[k];
    const read = (x) => x !== null && x !== undefined;
    if (n === undefined) { // absent from the hand-back's status listing, which is not proof of anything: read what is there now (`now.clean`) and compare it with HEAD
      const c = now.clean && now.clean[k];
      if (!c || !read(c.blob) || !read(c.index) || !read(c.head)) { why(hit ? { kind: 'deadline' } : { kind: 'unreadable', path: k }); out.left.push({ path: k, blob: c ? c.blob : null, index: c ? c.index : null }); continue; }
      if (c.index === c.head && c.blob === (c.head === 'absent' ? 'deleted' : c.head.split(' ')[1])) out.restored.push(k); // working file and index are HEAD's entry
      else out.left.push({ path: k, blob: c.blob, index: c.index });
      continue;
    }
    if (!read(n) || !read(ni) || (g !== undefined && !read(g)) || (gi !== undefined && !read(gi))) why(hit ? { kind: 'deadline' } : { kind: 'unreadable', path: k }); // a path that could not be read at either snapshot proves nothing
    else if (g === n && gi === ni) continue; // identical working content and index entry (mode, blob, every stage): noise. Nothing else is
    out.left.push({ path: k, blob: n, index: ni });
  }
  if (out.left.length > PATHS_MAX) { why({ kind: 'many_left' }); out.left_total = out.left.length; out.left = out.left.slice(0, PATHS_MAX); }
  return out;
}

// Who wrote what is in a judged head, for one tree (ADR 0058 amendment 5): 'none' (nothing the reviewer wrote can be in a head), 'head' (it committed on the
// branch), 'left' (it left content that differs from the committed state; whether a later commit took it is settled by review-left.cjs, and until it is the
// reviewer is an author), 'unread' (the snapshot, the baseline or the left content could not be read, so a write is not ruled out).
function authorship(out, grant, now) {
  if (grant.baseline_late) return { author: 'unread', unread_cause: { kind: 'baseline_late' } };
  if (out.changed === null) return { author: 'unread', unread_cause: grant.deadline_hit || now.deadline_hit ? { kind: 'deadline' } : { kind: 'snapshot', detail: out.error || null } };
  if (out.head_moved) return { author: 'head' };
  const f = now.left;
  // `none` is a positive proof and nothing else yields it: HEAD did not move, both snapshots kept the content of every listed path (working file and index
  // entry), every one was read, and each is identical at grant and hand-back (or clean now). The status signature (code, working size, modification time)
  // never decides: it does not see an index-only rewrite of a dirty path (`git apply --cached`) or a rewrite with the time put back. A path not kept
  // (more than ENTRIES_MAX, an older lease) or not read at either snapshot is `unread`, an author.
  if (!f || !f.kept || f.unknown) return { author: 'unread', left_unknown: true, unread_cause: (f && f.cause) || { kind: 'no_content' } };
  const kept = f.restored.slice(0, PATHS_MAX);
  const restored = f.restored.length ? { restored_count: f.restored.length, restored_paths: kept } : {};
  return f.left.length ? { author: 'left', left: f.left, left_count: f.left.length, ...restored } : { author: 'none', ...restored };
}

// The hand-back's `tree`: `{ worktree, head_at_grant, head_at_release, head_moved, changed, changed_paths, changed_count,
// note, error }`. `changed` is null when either snapshot could not be read whole.
function compare(grant, now) {
  const out = { worktree: grant.worktree, head_at_grant: grant.head, head_at_release: now.head, head_moved: null, changed: null, changed_paths: [], changed_count: null, note: null, error: grant.error || now.error || null };
  if (grant.head && now.head) out.head_moved = grant.head !== now.head;
  if (grant.hash && now.hash && out.head_moved !== null) {
    const statusChanged = grant.hash !== now.hash;
    out.changed = out.head_moved || statusChanged;
    if (statusChanged && grant.entries && now.entries) {
      const keys = new Set([...Object.keys(grant.entries), ...Object.keys(now.entries)]);
      const diff = [...keys].filter((k) => grant.entries[k] !== now.entries[k]).sort();
      out.changed_count = diff.length;
      out.changed_paths = diff.slice(0, PATHS_MAX);
    } else out.changed_count = statusChanged ? null : 0;
  }
  // A baseline taken after the worker had already acted under the lease cannot show what it did before: treated as changed.
  if (grant.baseline_late) { out.baseline_late = true; out.baseline_late_by = grant.baseline_late_by || []; out.changed = true; }
  Object.assign(out, authorship(out, grant, now));
  if (out.author === 'left' && out.changed === false) { // an index-only change: the tree did differ while the reviewer judged, which the signature could not show
    out.changed = true; out.changed_count = now.left.left.length; out.changed_paths = now.left.left.map((i) => i.path).slice(0, PATHS_MAX);
  }
  if (out.changed) {
    out.note = [
      out.baseline_late ? `the grant snapshot was taken after the worker had acted under the lease (${out.baseline_late_by.join(', ')}), so a change before it cannot be seen` : null,
      out.head_moved ? `HEAD moved from ${grant.head.slice(0, 12)} to ${now.head.slice(0, 12)} while the review lease was held` : null,
      out.changed_count !== 0 ? `${out.changed_count === null ? 'some' : out.changed_count} uncommitted or untracked path(s) changed while the review lease was held` : null,
    ].filter(Boolean).join('; ');
  }
  return out;
}

// The reviewer's scratch folder at the hand-back: scratch-dir.cjs, which reads nothing through a link.
const SD = require('./scratch-dir.cjs');

// The assign answer's lease: the grant snapshot stays on the row; the answer carries only its head and count, not every path.
const shown = (lease) => (lease.tree ? { ...lease, tree: { head: lease.tree.head, count: lease.tree.count, error: lease.tree.error, ...(Array.isArray(lease.tree.others) ? { others: lease.tree.others.map((o) => ({ task_id: o.task_id, head: o.head, count: o.count, error: o.error })) } : {}) } } : lease);

// A review over several tasks in several trees: the hand-back's `tree` is the primary's comparison with `trees` (one comparison per tree, named by its
// task) beside it, and `changed` true when any tree changed, false when none did, else null: the flag every reader keys on covers every tree.
function allTrees(primary, grant, now) {
  const each = [{ task_id: grant.task_id || null, ...primary }].concat(grant.others.map((o) => {
    const n = now && Array.isArray(now.others) ? now.others.find((x) => x.worktree === o.worktree) : null;
    return { task_id: o.task_id, ...(n ? compare(o, n) : { worktree: o.worktree, changed: null, error: 'no hand-back snapshot' }) };
  }));
  const changed = each.some((t) => t.changed === true) ? true : each.every((t) => t.changed === false) ? false : null;
  const moved = each.filter((t) => t.changed === true).map((t) => `task ${t.task_id || '?'} (${t.worktree})`);
  // `author` and what names it are the strongest over the trees (review-cover.cjs RANK), not the primary's: a second tree that says `left` makes the review `left`.
  const cover = require('./review-cover.cjs');
  const rank = (t) => { const s = cover.stateOf(t); return s ? cover.RANK[s.kind] : Infinity; };
  const top = each.reduce((a, t) => (rank(t) < rank(a) ? t : a), each[0]);
  const strong = top !== each[0] && rank(top) !== Infinity ? Object.fromEntries(['author', 'left', 'left_count', 'left_settled', 'unread_cause', 'restored_count', 'restored_paths'].filter((k) => top[k] !== undefined).map((k) => [k, top[k]])) : null;
  if (strong && strong.author === undefined) strong.author = 'unread'; // a tree with no hand-back snapshot has no author of its own: it reads as unread
  const base = strong ? Object.fromEntries(Object.entries(primary).filter(([k]) => !(k in strong) && !['left', 'left_count', 'left_settled', 'unread_cause', 'restored_count', 'restored_paths'].includes(k))) : primary;
  return { ...base, ...(strong || {}), changed, trees: each, ...(moved.length && !primary.changed ? { note: [primary.note, `the reviewed tree changed in ${moved.join(', ')}`].filter(Boolean).join('; ') } : {}) };
}

// release: what the hand-back gains for a review lease, `{ tree?, scratch? }`: the comparison with the grant snapshot, and the
// reviewer's scratch folder's size (flagged past 50 MB, never cut).
function handBack(dataDir, runId, workerId, grant, now) {
  const scratch = SD.facts(dataDir, runId, workerId);
  // A review lease with no grant snapshot (the attach failed or was discarded) says so rather than carrying no tree at all.
  const tree = !grant ? { changed: null, error: 'no grant snapshot was attached' }
    : !grant.worktree ? { changed: null, error: grant.error || 'the reviewed tree is not known' } // never snapshotted: say why
    : now ? compare(grant, now) : { changed: null, error: 'no hand-back snapshot' };
  return { ...(tree ? { tree: grant && Array.isArray(grant.others) && grant.others.length ? allTrees(tree, grant, now) : tree } : {}), ...(scratch ? { scratch } : {}) };
}

const norm = (p) => (typeof p === 'string' && p ? p.split('\\').join('/').replace(/\/+$/, '').toLowerCase() : null);

// The tree a review judges: the worktree of the task it reviews (its depends_on), not the reviewer's cwd. A task's own belay
// worktree (ADR 0053) when it has one, else the worktree the worker that last held a lease on it had when the lease was
// granted (its worker row as it stood then: an id can be reused later in another tree), else the newest worker row that names
// the task. A task whose own worktree was removed, or whose last holder's row at the grant names none, is an error and not a
// guess. `{ worktree, task_id }`, or `{ worktree: null, error }` when no reviewed task has a tree, or they are in more than one.
function treeOf(store, id) {
  const t = rows.current(store, 'task', id);
  const rec = t && t.worktree && typeof t.worktree === 'object' ? t.worktree : null;
  if (rec && rec.path) {
    if (rec.removed_at != null) return { error: 'the reviewed worktree was removed' };
    return { worktree: rec.path };
  }
  const holder = store.p("SELECT holder, granted_at FROM lease WHERE task_id = ? AND holder_role = 'worker' ORDER BY seq DESC LIMIT 1").get(id);
  if (holder) {
    const at = rows.history(store, 'worker', holder.holder).filter((w) => Number(w.written_at) <= Number(holder.granted_at)).pop();
    return at && typeof at.worktree === 'string' && at.worktree && !require('./home-folder.cjs').isHome(at.worktree, at.id) ? { worktree: at.worktree }
      : { error: `the worker ${holder.holder} that held the reviewed task has no worktree on record at its grant` };
  }
  const named = rows.currentAll(store, 'worker').filter((w) => w.task_id === id && typeof w.worktree === 'string' && w.worktree && !require('./home-folder.cjs').isHome(w.worktree, w.id)); // a home folder is no tree (ADR 0089 piece 1)
  named.sort((x, y) => (Number(y.started_at) || 0) - (Number(x.started_at) || 0));
  return named.length ? { worktree: named[0].worktree } : {};
}

function reviewedTree(store, task) {
  const found = [], errors = [];
  for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
    const r = treeOf(store, id);
    if (r.error) errors.push(r.error);
    else if (r.worktree) found.push({ worktree: r.worktree, task_id: id });
  }
  if (errors.length) return { worktree: null, error: errors[0] };
  const trees = [...new Set(found.map((f) => norm(f.worktree)))];
  if (!found.length) return { worktree: null, error: 'no task under review records a worktree, so the reviewed tree is not known' };
  if (trees.length > 1) { // a review of several tasks in several trees: the first is the primary (the grant snapshot's `tree`), every tree is named and snapshotted
    const byTree = new Map(); // one entry per tree, naming every task in it (two tasks in one tree are one tree)
    for (const f of found) { const k = norm(f.worktree); if (byTree.has(k)) byTree.get(k).task_ids.push(f.task_id); else byTree.set(k, { worktree: f.worktree, task_id: f.task_id, task_ids: [f.task_id] }); }
    return { ...found[0], trees: [...byTree.values()] };
  }
  return found[0];
}

// assign, inside its transaction: what this grant snapshots, or null for a task that is not a review. It reads the reviewed
// tasks' rows inside the same transaction. `cwd` is the reviewer's own directory, so the answer can say when they differ.
function grantTarget(store, task, worker) {
  if (!isReview(task) || !worker) return null;
  return { ...reviewedTree(store, task), cwd: worker.worktree || null };
}

// assign, after its transaction committed and before it answers: the grant snapshot, written onto the lease in a transaction of
// its own that reads the lease again and attaches the snapshot only if that lease is still the task's, unreleased and held by
// the same worker (a take-over, a cancel or a fast release in between discards it). The snapshot is taken here, not before
// the grant, because every read that authorises the grant belongs to its transaction (the contract test), and git cannot run
// inside one; it is still before the grant is known to anyone: assign has not answered, so neither the spawn's first message
// nor task_assign's delivery has reached the reviewer. Returns the answer with the lease shown as `shown` gives it.
// The grant is already committed when this runs, so a failure here never fails the assign: the answer names it, and the
// hand-back of a lease with no snapshot says none was attached. `baseline_late` marks a snapshot taken after the worker had
// already acted under the lease (its row's last event, a checkpoint, a permission request or a memory event newer than the
// grant), read in the attach's own transaction.
async function afterGrant(E, caller, out, target) {
  const lease = out && out.new_lease;
  if (!lease) return out;
  const review = reviewBlock(E, lease.holder, target);
  try {
    const deadline = deadlineOf(); // one for the primary and every other tree
    const tree = target.worktree ? await module.exports.snapshot(target.worktree, { blobs: true, deadline }) // through the export: the test seam for a change between the grant and here
      : { worktree: null, head: null, at: Date.now(), error: target.error };
    // The other trees of a review over several tasks: each snapshotted on its own, kept on the primary's `tree` as `others` (no new column).
    const others = target.trees && target.trees.length > 1 ? await Promise.all(target.trees.slice(1).map(async (o) => ({ task_id: o.task_id, task_ids: o.task_ids, ...(await module.exports.snapshot(o.worktree, { blobs: true, deadline })) }))) : null;
    const t = Date.now();
    const kept = E.store.tx(() => {
      const cur = rows.currentLeaseForTask(E.store, lease.task_id);
      if (!cur || cur.id !== lease.id || cur.released_at != null || cur.holder !== lease.holder || cur.holder_role !== 'worker') return null;
      const late = lateBy(E, cur);
      const mark = (s) => (late.length ? { ...s, baseline_late: true, baseline_late_by: late } : s);
      return rows.append(E.store, 'lease', { ...cur, tree: mark({ ...tree, ...(others ? { task_id: target.task_id || null, others: others.map(mark) } : {}) }) }, E.writtenBy(caller), t);
    });
    if (!kept) return { ...out, review };
    E.noteWrite();
    return { ...out, new_lease: shown(kept), review };
  } catch (e) {
    return { ...out, new_lease: { ...lease, tree: { error: `the grant snapshot was not attached: ${(e && e.message) || e}` } }, review };
  }
}

// The assign answer's `review`: the tree the review judges and the task it belongs to, and a note when the reviewer's cwd is
// not that tree, so the orchestrator can name the tree in its prompt. (The scratch folder is the tool answer's, compose.cjs.)
function reviewBlock(E, workerId, target) {
  const differs = target.worktree && target.cwd && norm(target.worktree) !== norm(target.cwd);
  return {
    tree: target.worktree, reviewed_task_id: target.task_id || null, cwd: target.cwd,
    ...(target.trees ? { trees: target.trees.map((o) => ({ tree: o.worktree, task_id: o.task_id, task_ids: o.task_ids })) } : {}), // a review over several tasks in several trees names each task's tree
    ...(target.error ? { error: target.error } : {}),
    ...(differs ? { note: `the reviewer's cwd is not the reviewed tree; belay tells the reviewer to work in ${target.worktree}` } : {}),
  };
}

// What the worker did under lease `l` before the snapshot: the sources newer than its grant, by name. `core_call` is the
// engine's in-memory time of the worker's last call: a worker learns of a grant before assign answers only by asking the core,
// so one that wrote without calling since the grant was doing pre-review work, which the baseline absorbs. An engine that
// started after the grant does not know, and says `owner_changed`.
function lateBy(E, l) {
  const store = E.store, since = Number(l.granted_at), id = l.holder, out = [];
  if (!(Number(E.startedAt) <= since)) out.push('owner_changed');
  else if (E.workerCalls && Number(E.workerCalls.get(id)) >= since) out.push('core_call'); // the same millisecond counts: the conservative side
  const w = rows.current(store, 'worker', id);
  if (w && Number(w.last_event_at) > since) out.push('last_event_at');
  const run = l.run_id || null; // the lease's run: worker ids repeat across runs, and evidence from an ended run still counts
  const newer = (sql) => !!store.p(sql).get(id, since, run, run);
  if (newer('SELECT 1 FROM checkpoint WHERE worker_id = ? AND written_at > ? AND (? IS NULL OR run_id IS NULL OR run_id = ?) LIMIT 1')) out.push('checkpoint');
  if (newer('SELECT 1 FROM permission WHERE worker_id = ? AND requested_at > ? AND (? IS NULL OR run_id IS NULL OR run_id = ?) LIMIT 1')) out.push('permission');
  if (newer('SELECT 1 FROM memory_event WHERE worker_id = ? AND written_at > ? AND (? IS NULL OR run_id IS NULL OR run_id = ?) LIMIT 1')) out.push('memory_event');
  return out;
}

// Reads, at the hand-back, every path the grant snapshot listed that the hand-back's status listing no longer does (`now.clean`, see cleanProof). Never throws:
// a read that fails leaves the path out, and a path with no proof is `unread`.
async function proveClean(grant, now, dl) {
  try {
    if (!grant || !now || !grant.blobs || !now.blobs || !now.worktree || now.error) return;
    const gone = Object.keys(grant.blobs).filter((k) => now.blobs[k] === undefined);
    if (!gone.length) return;
    now.clean = await cleanProof(now.worktree, gone, await prepare(String(now.worktree), Math.max(1, leftOf(dl)), process.env, { lineEndings: true, submodules: false }), dl, now.head);
  } catch { /* no proof is written, and a path without proof reads as unread */ }
}

// The hand-back snapshot of a lease's grant snapshot `tree`, every tree of it under ONE deadline (deadlineOf). `opts.now` is the test seam for the clock.
async function handBackSnapshot(tree, opts = {}) {
  const deadline = deadlineOf(opts.now);
  const now = await module.exports.snapshot(tree.worktree, { blobs: true, deadline });
  await proveClean(tree, now, deadline);
  if (deadline.now() >= deadline.at) now.deadline_hit = true;
  now.left = classify(tree, now);
  if (Array.isArray(tree.others) && tree.others.length) now.others = await Promise.all(tree.others.map(async (o) => { const n = await module.exports.snapshot(o.worktree, { blobs: true, deadline }); await proveClean(o, n, deadline); if (deadline.now() >= deadline.at) n.deadline_hit = true; return { task_id: o.task_id, ...n, left: classify(o, n) }; })); // each other tree, in the worktree its grant snapshot was
  return now;
}

// release: the hand-back snapshot, taken in the worktree the grant snapshot was, or null when the lease carries none.
async function releaseSnapshot(E, args) {
  if (args.result === undefined || !args.lease_id) return null;
  const l = rows.current(E.store, 'lease', args.lease_id);
  if (!(l && l.tree && l.tree.worktree)) return null;
  return handBackSnapshot(l.tree);
}

module.exports = { snapshot, compare, classify, blobsOf, indexOf, headOf, cleanProof, flaggedOf, stashOf, reviewedTree, grantTarget, afterGrant, lateBy, isReview, releaseSnapshot, handBackSnapshot, SNAPSHOT_BUDGET_MS, shown, handBack, scratchFacts: SD.facts, ENTRIES_MAX, PATHS_MAX };
