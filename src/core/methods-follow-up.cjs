'use strict';
// methods-follow-up.cjs — ADR 0064: a follow-up is a task made for a held review's should-fix findings. It is not a fix round: it
// carries no `repairs` and no `answers`, so max_fix_rounds never counts it and it never answers a refutation. Its own record is
// `follows_up: { review_id, review_ids, task_id, root }`, written only here, and its own cap is the run's max_follow_ups, counted
// per root work. It depends on the judged task and works in a tree of its own, cut from the judged head, so nothing shares a branch
// with the work it follows: the judged task stays done and integrable, and a fix of the follow-up gates only the follow-up. A policy step may
// instead work it in the work's own tree (`same_tree`, ADR 0064 amendment 2), once the work has merged: it then starts at the commit the work's merge took.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');

const FINDINGS_MAX = 2000; // bytes of findings quoted into the default spec

// A finding's severity, lower-cased with spaces, underscores and hyphens removed (the rule the review wake uses); only an object
// that says should-fix counts. A bare string, or a finding with no severity, is not one.
const shouldFix = (f) => !!f && typeof f === 'object' && !Array.isArray(f) && typeof f.severity === 'string' && f.severity.toLowerCase().replace(/[\s_-]/g, '') === 'shouldfix';

function defaultSpec(F, quoted, judged, E) {
  const room = Math.floor(FINDINGS_MAX / quoted.length);
  const said = quoted.map(({ review, findings }) => {
    const FS = require('./finding-scope.cjs'); // a review over several tasks: only the findings that concern this one (finding-scope.cjs)
    const covered = (Array.isArray(review.depends_on) ? review.depends_on : []).map((id) => rows.current(E.store, 'task', id)).filter(Boolean);
    const sc = FS.scope(findings, covered, judged, !!F.verdictDetail(review).scoped_to);
    let lines = sc.findings.map(F.findingLine).filter(Boolean).map((l) => `- ${l}`).join('\n');
    if (Buffer.byteLength(lines, 'utf8') > room) lines = `${Buffer.from(lines, 'utf8').subarray(0, room).toString('utf8')}...`;
    const detail = F.verdictDetail(review);
    return `Review ${review.id}${detail.summary ? ` said: ${detail.summary}` : ''}\n${FS.header(review, covered, judged, sc)}Findings:\n${lines}`;
  });
  const ids = quoted.map((q) => q.review.id).join(', ');
  return `Follow up on ${quoted.length > 1 ? 'reviews' : 'review'} ${ids} of task ${judged.id}. Task ${judged.id} is done and can be integrated without this task; this one covers the should-fix findings (original ask, task ${judged.id}, quoted in full below).\n${said.join('\n')}${F.inFull(judged)}`;
}

// The work a follow-up counts against, resolved through the whole chain: a follow-up's recorded root, else the work a fix repairs
// (a fix of a follow-up resolves to that follow-up's root), else the task itself. So every descendant counts against one work.
function rootOf(E, judged) {
  let t = judged;
  for (let i = 0; i < 100; i++) {
    if (t.follows_up && t.follows_up.root) return t.follows_up.root;
    if (!t.repairs) return t.id;
    const next = rows.current(E.store, 'task', t.repairs);
    if (!next) throw err('E_NOT_FOUND', `task ${t.id} repairs ${t.repairs}, which has no row in this store`, { task_id: t.id, missing_repairs: t.repairs });
    t = next;
  }
  throw err('E_PRECONDITION', `the repairs chain of task ${judged.id} does not end in 100 steps; it may loop, so no root work can be named`, { task_id: judged.id });
}

const reviewIdsOf = (t) => (Array.isArray(t.follows_up.review_ids) ? t.follows_up.review_ids : [t.follows_up.review_id]);
// A follow-up of this run, in any state but cancelled, for this judged task that already covers the review (the idempotency key).
const openFor = (E, runId, taskId, reviewId) => rows.currentAll(E.store, 'task').find((t) => t.follows_up && t.follows_up.task_id === taskId && t.run_id === runId && t.state !== 'cancelled' && reviewIdsOf(t).includes(reviewId)) || null;

// The tasks of this run that follow up `root` and count against the cap: every state but cancelled (review-state.cjs followCounts, which `follow_ups_left` reads too).
const usedFor = (E, runId, root) => {
  const { followCounts } = require('./review-state.cjs');
  return rows.currentAll(E.store, 'task').filter((t) => t.follows_up && t.follows_up.root === root && t.run_id === runId && followCounts(t)).length;
};
const capOf = (E, runId) => { const run = rows.current(E.store, 'run', runId); return run && run.max_follow_ups != null ? Number(run.max_follow_ups) : null; };

// Called by task.create for a task that follows up, in the turn that writes it: a follow-up already open for the review is
// reported (E_EXISTS naming it, so the caller returns it), then the cap (decision 5), writing nothing. A run row with no value
// (an operator's own session, an older store) is not enforced.
// `tree` is the work's own tree a same-tree follow-up inherits (null for one given a tree of its own, which this rule does not touch): it is written only while that tree is clear (follow-up-tree.cjs).
function checkCap(E, caller, id, fu, tree) {
  const open = openFor(E, caller.run_id, fu.task_id, fu.review_id);
  if (open) throw err('E_EXISTS', `a follow-up for review ${fu.review_id} is already open: ${open.id}`, { follow_up_existing: open.id });
  const cap = capOf(E, caller.run_id);
  if (cap != null) {
    const used = usedFor(E, caller.run_id, fu.root);
    if (used >= cap && !require('./follow-up-request.cjs').granted(E, caller.run_id, fu.review_id, fu.root)) { // past the limit: only the follow-up the orchestrator asked for (follow-up-request.cjs)
      throw err('E_FOLLOW_UPS', `work ${fu.root} already has ${used} follow-up${used === 1 ? '' : 's'} and this run's max_follow_ups is ${cap}; nothing was written. Use task_create for work that should not be counted, or leave the findings open`, { task_id: id, root: fu.root, used, max_follow_ups: cap });
    }
  }
  if (tree) require('./follow-up-tree.cjs').assertClear(E, id, fu, tree);
}

// The commit the work was judged at, where integrate merges it (judged.commitOf from the branch tip), never the head an evaluation
// stood on: a work judged with uncommitted changes has no such commit until it is committed as judged.
async function judgedCommit(judged, rec) {
  const G = require('./git.cjs'), J = require('./judged.cjs');
  const tip = await G.run(rec.repo, ['rev-parse', '--verify', `refs/heads/${rec.branch}^{commit}`]);
  const sha = tip.ok && J.judgedOf(judged) ? await J.commitOf(rec.repo, judged, tip.stdout.trim()) : null;
  if (!sha) {
    throw err('E_PRECONDITION', `no commit on ${rec.branch} is what task ${judged.id} was judged on; commit exactly the judged state in its tree, then call again`, { task_id: judged.id, branch: rec.branch, branch_head: tip.ok ? tip.stdout.trim() : null });
  }
  return sha;
}

async function followUp(E, caller, args) {
  const T = require('./methods-task.cjs'), F = require('./methods-task-fix.cjs'), RS = require('./review-state.cjs');
  if (!args.review_id || typeof args.review_id !== 'string') throw err('E_ARGS', 'task.fixFromReview with follow_up needs the review_id of a review that held');
  if (args.same_tree !== undefined && typeof args.same_tree !== 'boolean') throw err('E_ARGS', 'task.fixFromReview same_tree must be a boolean');
  if (args.same_tree === true && !require('./policy-stamp.cjs').openClaim(E, caller)) throw err('E_ARGS', "task.fixFromReview same_tree is the plan's: only a policy step works a follow-up in the work's own tree; for a tree of its own call without same_tree, then task_assign the task to the worker you choose");
  const review = rows.current(E.store, 'task', args.review_id);
  if (!review) throw err('E_NOT_FOUND', `no task row exists for ${args.review_id}`, { review_id: args.review_id });
  if (!RS.isReview(review)) throw err('E_ARGS', `task ${review.id} is not a review task (its acceptance has no verdict: true); pass the id of the review task that judged the work`, { review_id: review.id });
  const under0 = Array.isArray(review.depends_on) ? review.depends_on : [];
  const judged0 = under0.length === 1 ? under0[0] : args.repairs;
  if (!judged0 || !under0.includes(judged0)) {
    throw err('E_ARGS', `review ${review.id} judged ${under0.length} tasks (${under0.join(', ')}); name the one to follow up as repairs`, { review_id: review.id, depends_on: under0 });
  }
  const view = require('./review-verdicts.cjs').viewFor(review, judged0, (i) => rows.current(E.store, 'task', i)); // a review that handed back a verdict for each task: this task's own
  const verdict = RS.verdictOf(view);
  if (verdict !== 'holds') {
    throw err('E_PRECONDITION', `review ${review.id} is ${verdict}, not holds; a follow-up is for a review that held${verdict === 'refuted' ? ' (call without follow_up for a refuted review)' : ''}`, { review_id: review.id, state: review.state, review: verdict });
  }
  const under = Array.isArray(review.depends_on) ? review.depends_on : [];
  const judgedId = under.length === 1 ? under[0] : args.repairs;
  if (!judgedId || !under.includes(judgedId)) {
    throw err('E_ARGS', `review ${review.id} judged ${under.length} tasks (${under.join(', ')}); name the one to follow up as repairs`, { review_id: review.id, depends_on: under });
  }
  const judged = rows.current(E.store, 'task', judgedId);
  if (!judged) throw err('E_NOT_FOUND', `review ${review.id} depends on ${judgedId}, which has no row in this store`, { review_id: review.id, missing: judgedId });
  if (judged.state !== 'done') throw err('E_PRECONDITION', `task ${judged.id} is ${judged.state}, not done; a follow-up follows work that is done`, { review_id: review.id, task_id: judged.id, state: judged.state });
  const all = rows.currentAll(E.store, 'task');
  const ix = RS.index(E.store, all);
  const stands = RS.ofTask(judged, ix);
  if (stands && stands.state !== 'holds') {
    throw err('E_PRECONDITION', `${stands.unreviewed_fix ? `the work's fix ${stands.unreviewed_fix} has no review (review ${stands.review_id} held before it); review that fix first` : `the work's review is ${stands.state}, decided by review ${stands.review_id}; that review decides before this one. Fix or re-judge first`}`, { review_id: review.id, task_id: judged.id, deciding_review: stands.review_id, state: stands.state });
  }
  const root = rootOf(E, judged), cap = capOf(E, caller.run_id);
  const left = () => (cap == null ? null : Math.max(0, cap - usedFor(E, caller.run_id, root)));
  const reply = (row, extra) => ({ ...row, from_review: review.id, ...extra, follow_ups_left: left() });
  const open = openFor(E, caller.run_id, judged.id, review.id);
  if (open) return reply(open, { existing: true });
  // Every held review of this work that no follow-up covers yet is quoted, so another reviewer's findings are not dropped.
  const covered = new Set(all.filter((t) => t.follows_up && t.state !== 'cancelled' && t.follows_up.task_id === judged.id).flatMap(reviewIdsOf));
  const chain = [ix.rootOf(judged), ...(ix.fixesOf.get(ix.rootOf(judged)) || []).map((f) => f.id)]; // a panel: the reviews of the work and of its fixes
  const others = chain.flatMap((id) => ix.reviewsOf.get(id) || []).filter((r) => r.id !== review.id && RS.verdictOf(r) === 'holds' && !covered.has(r.id));
  const findingsOf = (r) => (Array.isArray(F.verdictDetail(r).findings) ? F.verdictDetail(r).findings : []).filter(shouldFix);
  const quoted = [view, ...others].map((r) => ({ review: r, findings: findingsOf(r) })).filter((q) => q.findings.length);
  // Past the limit, the orchestrator's call is a request for one more, carried out by the plan (follow-up-request.cjs); a policy step's claim makes the task itself.
  if (cap != null && usedFor(E, caller.run_id, root) >= cap && !require('./policy-stamp.cjs').openClaim(E, caller)) {
    return require('./follow-up-request.cjs').ask(E, caller, { review, judged, root, rootRow: rows.current(E.store, 'task', root), cap, used: usedFor(E, caller.run_id, root), findings: findingsOf(view).length, args });
  }
  let spec = typeof args.spec === 'string' && args.spec.trim() ? args.spec : null;
  if (!spec) {
    if (!quoted.length) throw err('E_ARGS', `review ${review.id} lists no should-fix finding; pass spec to say what the follow-up is for`, { review_id: review.id });
    spec = defaultSpec(F, quoted, judged, E);
  }
  const reviewIds = [review.id, ...quoted.map((q) => q.review.id).filter((id) => id !== review.id)];
  // Its own tree and branch, cut from the head the work was judged at (the tree-making of task.create, removed again if the write is refused).
  // `same_tree` (a policy step's, made only once the work has merged): the follow-up is worked in the work's own tree and branch by the builder that wrote it. Its
  // `base` is the commit the work's merge took, so its review and its files check see only the follow-up's own change. The judged commit is found first, so a work with none is refused as before.
  const rec = F.inheritedTree(judged);
  let cut = rec ? await judgedCommit(judged, rec) : null;
  // A same-tree follow-up starts at the commit the newest merge in the tree took: the work's (a conflict fix's, when the work merged through one) or, for a later follow-up, the
  // merged earlier follow-up's (the plan makes the next one only after that merge), so the diff its reviewer is told to read is only the follow-up.
  if (args.same_tree === true && rec) {
    const IP = require('./integration-policy.cjs');
    const TD = require('./task-derived.cjs'), ctx = TD.context(E);
    const merged = all.filter((t) => t.follows_up && t.state !== 'cancelled' && t.follows_up.root === root && t.worktree && t.worktree.inherited_from != null && (TD.of(t, ctx).integration || {}).state === 'merged').sort((a, b) => Number(b.seq) - Number(a.seq));
    const last = merged[0] || rows.current(E.store, 'task', root);
    const taken = (await IP.targetsOf(E, [last], rec.repo)).get(last.id);
    if (taken && taken.sha) cut = taken.sha;
  }
  const shared = args.same_tree === true && rec ? rec : null;
  let row;
  try {
    row = await T.create(E, caller, {
      spec,
      acceptance: args.acceptance !== undefined ? args.acceptance : require('./acceptance-scope.cjs').inherit(E, caller.run_id, judged.acceptance), // the parent's, less what the run's merge checks cover
      files_owned: F.ownedSet(args.files_owned, judged, rec),
      depends_on: [judged.id],
      ...(judged.memory_queries ? { memory_queries: judged.memory_queries } : {}),
      ...(shared ? { base: cut } : cut ? { worktree: cut } : {}),
      ...(args.id ? { id: args.id } : {}),
    }, { follows_up: { review_id: review.id, review_ids: reviewIds, task_id: judged.id, root }, ...(shared ? { worktree: shared } : {}) });
  } catch (e) {
    const id = e && e.code === 'E_EXISTS' && e.detail && e.detail.follow_up_existing;
    const again = id && rows.current(E.store, 'task', id);
    const d = (e && e.detail) || {};
    if (again) return reply(again, { existing: true, ...(d.rollback_incomplete ? { rollback_incomplete: true, left: d.left } : {}), ...(d.rollback ? { rollback: d.rollback } : {}) });
    throw e;
  }
  return reply(row, {});
}

// The id of the follow-up `s` is or repairs (a fix of a follow-up, however deep), or null: the chain a task belongs to when it is worked in a follow-up's tree.
function followUpOf(E, s) {
  let t = s;
  for (let i = 0; i < 100 && t; i++) {
    if (t.follows_up) return t.id;
    t = t.repairs ? rows.current(E.store, 'task', t.repairs) : null;
  }
  return null;
}

module.exports = { followUp, checkCap, shouldFix, rootOf, followUpOf };
