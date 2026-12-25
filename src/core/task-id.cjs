'use strict';
// task-id.cjs — the id of a task that belay makes itself, read from the work it belongs to instead of a random one:
//   <work>-fix-N, <work>-conflict-N (a fix the plan made for a merge conflict), <work>-commit-N (the ask to commit a fix, commit-fix.cjs), <work>-followup-N, <work>-review (then -review-2, ...).
// <work> is the root of the work: a fix of a fix is <root>-fix-2, a follow-up is <root>-followup-N, a review of a fix is <fix id>-review.
// A task made by hand with no `id` and none of these relations keeps a generated id. Pure but for reading the store.
//
// The collision rule: the first free number from 1 (the first free suffix for a review), free meaning no task of the store has that id
// when compared without regard to case (two ids that differ only in case would name one folder on a case-insensitive file system), and
// none of the ids already handed out by the same call (`taken`). The id must stay a path id (path-id.cjs: at most 64 characters, because it
// becomes a folder and a branch name): when work + suffix is longer, the work part is cut and a six-character digest of the whole work id is
// put before the suffix, so two long ids with a common start still get two names. A work whose id is a UUID (36 characters) fits whole.
// Existing stores keep their UUID ids: nothing here renames a row, and no code reads a task id by its shape.

const crypto = require('node:crypto');
const rows = require('./rows.cjs');
const { isPathId } = require('./path-id.cjs');

const MAX = 64;
const DIGEST = 6;

// The root work of a task: its `repairs` chain followed to the end (a fix of a fix names the work it began from).
function rootOf(store, id) {
  let cur = id;
  for (let n = 0; n < 100; n++) {
    const t = rows.current(store, 'task', cur);
    if (!t || !t.repairs) return cur;
    cur = t.repairs;
  }
  return cur;
}

// -> { kind, work } for a task belay makes from another, else null. `conflict`: a policy step `fix_conflict` is open for the caller.
function kindOf(E, caller, args, own) {
  if (own && own.follows_up && typeof own.follows_up.root === 'string') return { kind: 'followup', work: own.follows_up.root };
  if (typeof args.repairs === 'string' && args.repairs) {
    const claim = require('./policy-stamp.cjs').openClaim(E, caller);
    const ask = require('./commit-fix.cjs').claimAsksFix(claim, (id) => rows.current(E.store, 'task', id));
    return { kind: claim && claim.step === 'fix_conflict' ? 'conflict' : ask ? 'commit' : 'fix', work: rootOf(E.store, args.repairs) };
  }
  const dep = Array.isArray(args.depends_on) && args.depends_on.length === 1 ? args.depends_on[0] : null;
  if (args.acceptance && args.acceptance.verdict === true && typeof dep === 'string' && dep) return { kind: 'review', work: dep };
  return null;
}

// Ids a batch call has chosen and not yet written (its trees are made between the choice and the write, with awaits): another call in this process skips them.
const held = new Set();
const release = (taken) => { for (const id of taken) held.delete(id); };

const used = (store, taken, id) => taken.has(id.toLowerCase()) || held.has(id.toLowerCase()) || !!store.p('SELECT 1 AS x FROM task WHERE lower(id) = lower(?) LIMIT 1').get(id);

function fit(work, suffix) {
  if (work.length + suffix.length <= MAX) return `${work}${suffix}`;
  const digest = crypto.createHash('sha1').update(work).digest('hex').slice(0, DIGEST);
  return `${work.slice(0, MAX - suffix.length - DIGEST - 1)}-${digest}${suffix}`;
}

// -> the id, or null when the task has no work it belongs to (the caller then generates one). `taken`: lower-cased ids this call already chose.
function derive(E, caller, args, own, taken = new Set(), reserve = false) {
  const k = kindOf(E, caller, args, own);
  if (!k || !isPathId(k.work.slice(0, 1) + 'x')) return null; // a work id that is not even a start of a path id gives nothing to build on
  for (let n = 1; n < 10000; n++) {
    const suffix = k.kind === 'review' ? (n === 1 ? '-review' : `-review-${n}`) : `-${k.kind}-${n}`;
    const id = fit(k.work, suffix);
    if (!isPathId(id) || used(E.store, taken, id)) continue;
    taken.add(id.toLowerCase());
    if (reserve) held.add(id.toLowerCase());
    return id;
  }
  return null;
}

module.exports = { derive, release, kindOf, rootOf, MAX };
