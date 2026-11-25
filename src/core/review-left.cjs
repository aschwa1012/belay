'use strict';
// review-left.cjs — did a commit take what a reviewer left in the tree? (ADR 0058 amendment 5.) A review hand-back whose tree comparison says
// `author: 'left'` names the paths the reviewer left differing from the committed state (H, at the head it judged), with the blob id of what each held.
// Such a reviewer is an author of the work on that branch, and nothing here ever ends that: the reviewer's text can be in the index, copied to another path,
// or committed later, and no check of the one path (that it holds H again, that no commit touched it) rules that out. What is decided here is only WHICH
// commit took a left path, so the refusal can name it: the first later commit that leaves anything but H (the content at the hand-back's head, byte for
// byte) at the path, by identity and not by comparing lines. It is decided at the writes that can know it: a work or fix task's release and the recording
// of belay's commit. git runs before the transaction, never inside it; the commits are written onto the review's hand-back as `tree.left_settled`
// (`trees[i]` for one tree of several): `{ at, by, took: [{ path, commit }] }`, and only when there is at least one. A hand-back with no `left_settled`
// is `left`, which is an author as much as one with it (review-cover.cjs). Never throws.

const fs = require('node:fs');
const rows = require('./rows.cjs');
const cover = require('./review-cover.cjs');
const { safeGit, prepare } = require('./git-safe.cjs');

const GIT_BOUND_MS = 15000;
const TEXT_MAX = 1024 * 1024; // git output kept per call
const COMMITS_MAX = 100; // commits on one path since the review that are looked at; more is not decided
const REVIEWS_MAX = 20; // pending review hand-backs settled by one write
const TOOK_MAX = 5; // commits named in the settlement
const SETTLE_BUDGET_MS = 5000; // one settling pass, every review and path of it together
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// The trees of a review row that are waiting for a settlement: `[{ ix, t }]` (`ix` null for the one tree of a plain review).
function pendingOf(task) {
  const tree = cover.isReview(task) && task.handoff && typeof task.handoff.tree === 'object' ? task.handoff.tree : null;
  if (!tree) return [];
  const each = Array.isArray(tree.trees) && tree.trees.length ? tree.trees.map((t, ix) => ({ ix, t })) : [{ ix: null, t: tree }];
  return each.filter(({ t }) => t && t.author === 'left' && Array.isArray(t.left) && t.left.length && t.worktree && !(t.left_settled && Array.isArray(t.left_settled.took)));
}

// A pending review is looked at by the hand-back of a task when the task is in the unit the review covers, shares its branch or is worked in its tree.
function related(tasks, review, t, rt) {
  const deps = Array.isArray(review.depends_on) ? review.depends_on : [];
  if (cover.unitOf(tasks, deps).has(rt.id)) return true;
  const key = cover.keyOf(rt);
  if (key && deps.some((d) => { const x = tasks.find((y) => y.id === d); return x && cover.keyOf(x) === key; })) return true;
  return !!(rt.worktree && rt.worktree.path && norm(rt.worktree.path) === norm(t.worktree));
}

// A path's version at a revision, by identity only: { sha } | { missing: true } | { unreadable: true }. Content is never compared line by line: whether a
// rewrite still holds a reviewer's text cannot be decided soundly (three review rounds each found another case), so only an exact restoration clears.
async function blobAt(g, spec) {
  const id = await g(['rev-parse', '--verify', '-q', spec]);
  if (id.executable && id.exit_code === 1) return { missing: true };
  const sha = String(id.stdout || '').trim();
  return id.executable && id.exit_code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? { sha } : { unreadable: true };
}
const same = (a, b) => (a.missing && b.missing) || (a.sha && b.sha && a.sha === b.sha);

// The first commit after `from` up to `tip` that touches `path` and leaves anything but H (the content at `from`, byte for byte) there: its id; null when
// every commit that touched it restored H exactly, or none did; undefined when git cannot say. The reviewer's content is then in a head, or cannot be ruled out.
async function tookBy(g, from, tip, path_) {
  if (!from || !tip) return undefined;
  if (from === tip) return null;
  const l = await g(['log', '--format=%H', '--reverse', '--full-history', `${from}..${tip}`, '--', `:(literal)${path_}`]);
  if (!l.executable || l.exit_code !== 0 || l.truncated) return undefined;
  const shas = String(l.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (shas.length > COMMITS_MAX) return undefined;
  const H = await blobAt(g, `${from}:${path_}`);
  if (H.unreadable) return undefined;
  for (const sha of shas) {
    const V = await blobAt(g, `${sha}:${path_}`);
    if (V.unreadable) return undefined;
    if (!same(V, H)) return sha;
  }
  return null;
}

// -> the commits that took a left path: `[{ path, commit }]`, empty when none is known. Empty is not a clearance: the reviewer's text can be in the index, in
// another path or in a later commit, so a left hand-back stays an author whether or not a commit is named here.
// `dl` (`{ at, now }`) is the deadline of the whole settling pass: each git call gets the lesser of its bound and what is left, and a call not reached in time
// is not made and reads as a timeout, so its path is not named.
async function decide(t, dl) {
  const took = [];
  const wt = String(t.worktree);
  if (!fs.existsSync(wt)) return took;
  const left = () => (dl ? Math.min(GIT_BOUND_MS, dl.at - dl.now()) : GIT_BOUND_MS);
  if (left() <= 0) return took;
  const prepared = await prepare(wt, left(), process.env, { lineEndings: true });
  if (prepared.error) return took;
  const g = (args) => (left() <= 0 ? Promise.resolve({ executable: true, exit_code: null, timed_out: true, stdout: '', stderr: 'the settling deadline passed' }) : safeGit(args, wt, left(), { prepared, tail: TEXT_MAX }));
  const tipRes = await g(['rev-parse', 'HEAD']);
  const tip = tipRes.executable && tipRes.exit_code === 0 && /^[0-9a-f]{40,64}$/.test(String(tipRes.stdout || '').trim()) ? String(tipRes.stdout).trim() : null;
  for (const item of t.left) {
    if (typeof item.blob !== 'string') continue;
    const hit = await tookBy(g, t.head_at_release, tip, item.path);
    if (hit) took.push({ path: item.path, commit: hit });
  }
  return took;
}

const settled = (tree, ix, fact) => {
  if (ix === null) return tree.author === 'left' && !tree.left_settled ? { ...tree, left_settled: fact } : null;
  const one = Array.isArray(tree.trees) ? tree.trees[ix] : null;
  if (!one || one.author !== 'left' || one.left_settled) return null;
  return { ...tree, trees: tree.trees.map((x, i) => (i === ix ? { ...x, left_settled: fact } : x)), ...(ix === 0 ? { left_settled: fact } : {}) };
};

// After a work or fix hand-back, or the recording of belay's commit, for task `taskId`: settle every review hand-back waiting on its branch.
// It is awaited inside lease.release and task.recordCommit after their own write, and it only adds the name of a commit, so the whole pass has ONE short
// deadline (SETTLE_BUDGET_MS, far inside the 30 s the client waits): what is not decided in time stays pending, an author, and a later release looks again.
// `opts.now` is the test seam for the clock.
async function settle(E, caller, taskId, opts = {}) {
  try {
    const clock = typeof opts.now === 'function' ? opts.now : Date.now, dl = { at: clock() + SETTLE_BUDGET_MS, now: clock };
    const work = E.store.tx(() => {
      const rt = rows.current(E.store, 'task', taskId);
      if (!rt || cover.isReview(rt)) return [];
      const tasks = rows.currentAll(E.store, 'task');
      const out = [];
      for (const r of tasks) {
        for (const { ix, t } of pendingOf(r)) if (out.length < REVIEWS_MAX && related(tasks, r, t, rt)) out.push({ review_id: r.id, lease_id: r.handoff.lease_id, ix, t });
      }
      return out;
    });
    if (!work.length) return;
    const decided = [];
    for (const w of work) { if (dl.at - dl.now() <= 0) break; decided.push({ ...w, d: await decide(w.t, dl) }); }
    const at = Date.now();
    const wrote = E.store.tx(() => {
      let n = 0;
      for (const x of decided) {
        if (!x.d.length) continue; // no commit named: the row stays as it is, and a left hand-back is an author
        const cur = rows.current(E.store, 'task', x.review_id);
        if (!cur || !cur.handoff || cur.handoff.lease_id !== x.lease_id || !cur.handoff.tree) continue;
        const tree = settled(cur.handoff.tree, x.ix, { at, by: taskId, took: x.d.slice(0, TOOK_MAX) });
        if (!tree) continue;
        rows.append(E.store, 'task', { ...cur, handoff: { ...cur.handoff, tree } }, E.writtenBy(caller), at);
        n++;
      }
      return n;
    });
    if (wrote) E.noteWrite();
  } catch { /* nothing is recorded, and an unrecorded fact is an author */ }
}

module.exports = { settle, pendingOf, decide, tookBy, SETTLE_BUDGET_MS };
