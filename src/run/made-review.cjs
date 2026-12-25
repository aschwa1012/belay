'use strict';
// made-review.cjs — a review task the orchestrator made, with a `review` step of its own (`policy: { review: { worker } | { spawn, share? } }` on the review
// task). belay drives it as it drives a plan's own review: once every task it depends on is done, the step assigns the named worker or spawns the reviewer
// (one spawner per share label); the hand-back is evaluated as any review's, and one that gave no verdict, or an invalid per-task `verdicts` form, is asked
// again once (policy-rounds.cjs) before the orchestrator is woken with the tasks left out (policy-wakes.cjs E5). The works it covers then follow their own
// plans from their own view of the verdict (review-trigger.cjs). A review made WITHOUT a `review` step stays the orchestrator's to hand out: `unassigned` says
// when it has been waiting. Pure: rows in, an answer out.

const RS = require('../core/review-share.cjs');
const RV = require('../core/review-verdicts.cjs');

const { isMade, parse, isReviewRow } = require('../core/review-made.cjs'); // which reviews are made (a core fact: task_create's figures read it too)
const depsOf = (t) => (Array.isArray(t && t.depends_on) ? t.depends_on : []);

// The review tasks whose own review step handed them out or is handing them out now: such a review is not driven again when its reviewer died and the core put it back
// to `open` under a new row version (the relaunch owns that). A step that ended `exception` or `skipped` is keyed by the row version, so the review is taken again
// (a new claim) once the orchestrator has amended or rewritten it. Computed once per pass by the caller.
const drivenIds = (steps) => new Set((steps || []).filter((s) => s.step === 'review' && s.task_id && ['done', 'superseded', 'started'].includes(s.outcome)).map((s) => s.task_id));

// The first covered task with a belay tree: where a spawned reviewer starts (a reviewer reads the other trees by path).
const treeTaskOf = (x, byId) => depsOf(x).find((d) => { const w = byId.get(d); return w && w.worktree && w.worktree.path && !w.worktree.removed_at; }) || depsOf(x)[0] || x.id;

// The review step for made review `x` when it is due: open, held by no one, never handed back, every task it covers done, its step not taken yet. Pushes onto
// `ctx.out` (through the share label's one-spawner rule, review-share.cjs admit) and returns the candidate, or null. `ctx`: { byId, steps, runId, shares (a getter of
// the label -> reviewer map), spawning, taken (the claimed steps by key), halted, out, driven (a getter of drivenIds) }.
function candidate(x, rev, ctx) {
  const deps = depsOf(x);
  if (x.state !== 'open' || x.lease || x.handoff != null || !deps.length || ctx.driven().has(x.id)) return null;
  if (!deps.every((d) => { const w = ctx.byId.get(d); return !!w && w.state === 'done'; })) return null;
  const plan = parse(x.policy);
  const sh = RS.labelOf(plan);
  const lw = sh ? ctx.shares().get(sh) : null; // the label's reviewer, once its first review step has one
  if (lw && lw.outcome !== 'done') return null; // a reviewer still being spawned for the label is waited for: the next pass hands this review to it
  const t = { table: 'task', id: x.id, seq: Number(x.seq) || 0 };
  const takeable = !(ctx.halted && ctx.halted.has(x.id)) && !ctx.taken.has(`review|task|${x.id}|${t.seq}`); // only a task the pass can take may be elected to spawn: a failed or halted one must not strand the label
  if (!takeable && sh && !lw) return null;
  const review = lw ? { worker: lw.worker, share: sh } : plan.review;
  const cand = { step: 'review', task_id: x.id, trigger: t, policy_rev: rev, review, worker: review.worker || (review.spawn && review.spawn.worker_id) || null, made: true, cover: deps, tree_task: treeTaskOf(x, ctx.byId), root_id: x.id };
  RS.admit(ctx.spawning, sh && !lw ? sh : null, cand, ctx.out);
  return cand;
}

// Whether the works a made review covers all need its reviewer no more (policy-retire.cjs): the review is cancelled, or every covered work is finished by `finished(workRow)`.
const finished = (x, byId, done) => x.state === 'cancelled' || (depsOf(x).length > 0 && depsOf(x).every((d) => { const w = byId.get(d); return !w || done(w); }));

// Why a made review over several tasks gave nothing to judge by (the E5 wake names the tasks left out): short, from the verdict check the core wrote.
// The wake keeps the START of this text when it must cut (uuid ids leave it about 30 bytes), so the count and the pointer to where the full list is read (task_list) come first and
// the ids last, whole while they fit and otherwise the first one whole with the count of the rest.
const ids = (a, room = 70) => { const all = a.join(', '); return Buffer.byteLength(all) <= room ? all : `${a[0]} and ${a.length - 1} more`; };
// Whether the review was not counted because it held and listed a blocking finding (core/verdict.cjs): the wake says so for any review, of one task too.
const contradicts = (x) => { const c = RV.checkOf(x), f = c && c.detail && c.detail.form; return !!(f && Array.isArray(f.contradicted) && f.contradicted.length); };
function leftOut(x) {
  const c = RV.checkOf(x);
  const d = c && c.detail ? c.detail : {};
  const f = d.form || null;
  const m = depsOf(x).length;
  const of = (a, what) => `${a.length}/${m} ${what} (task_list): ${ids(a)}`;
  if (f && f.missing && f.missing.length) return of(f.missing, 'no verdict');
  if (f && f.bad && f.bad.length) return of(f.bad, 'bad verdict');
  if (f && f.unknown && f.unknown.length) return of(f.unknown, 'not covered');
  if (contradicts(x)) return of(f.contradicted, 'held with a blocking finding');
  return `${m}/${m} no usable verdict (task_list): ${String(d.reason || 'it handed back no verdict').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 60)}`;
}

// A review the orchestrator made with NO review step of its own: open, held by no one, never handed back, every task it covers done. belay hands out nothing for it
// (a plan makes no review of a work that already has one), so it waits for the orchestrator. -> { since (when the last covered task was done, or the review written) } or null.
// A review a plan step made is the plan's, and the run with no plan at all has no executor to say anything.
function unassigned(x, byId) {
  const deps = depsOf(x);
  if (!isReviewRow(x) || x.repairs || x.policy_made === true || isMade(x) || x.state !== 'open' || x.lease || x.handoff != null || !deps.length) return null;
  const rows = deps.map((d) => byId.get(d));
  if (!rows.every((w) => w && w.state === 'done')) return null;
  const at = (w) => Number((w.results && w.results.evaluated_at) || w.written_at) || 0;
  return { since: Math.max(Number(x.written_at) || 0, ...rows.map(at)) };
}

const NOTICE = 'every task it judges is done and no worker holds it; belay hands out a review you made without a review step of its own only when you ask: task_assign it, or amend it with policy { review: { worker } } or { review: { spawn } }';

module.exports = { isMade, drivenIds, treeTaskOf, candidate, finished, leftOut, contradicts, unassigned, NOTICE, isReviewRow };
