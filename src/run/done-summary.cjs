'use strict';
// done-summary.cjs — the result a done wake reports, from store rows only: which works merged and how they got there, the follow-ups, the fix tasks made,
// the reviews, the should-fix findings left, the tasks not merged and why, the agents and the cost. `summaryOf` builds the whole object (the watcher records it
// as the run's `last_done`, which `status` returns); `textOf` renders as much of it as the wake line holds.
//
// The line is bounded twice over: the interactive mod caps a wake at 221 bytes (release-eval.cjs WAKE_TEXT_MAX) and a claimed wake carries ` (ref xxxxxxxx)`
// (15 bytes, wake-ref.cjs) that is never cut, so the body holds 206. One text serves the headless and the interactive wake.
// What the orchestrator acts on is never dropped and comes first, as counts: not merged (by reason), should-fix left, halted. Short ids follow in the room
// that is left. What may go, last first: the ids, the branch, agents and cost, fix tasks and reviews, the planned/follow-up split, how the works merged.
// A line that lost a fact ends with a pointer to `last_done` in `status`, which can be read at any time and claims nothing.

const PW = require('./policy-wakes.cjs');
const RQ = require('../core/follow-up-request.cjs');

const REF_TAIL = 15;
const BODY_MAX = 221 - REF_TAIL;
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// A merge that did not land says so itself; otherwise the plan says why belay did not merge it.
const INTEGRATION_WHY = new Set(['conflict', 'failed', 'abandoned', 'merging']);
const LABEL = { conflict: 'conflict', failed: 'failed', cancelled: 'cancelled', 'no plan': 'no plan' };
const labelOf = (why) => LABEL[why] || 'other';

// The fix of work `t` that the orchestrator made by hand and merged with no review of its own, when the work's own review held up to it (core review-state.cjs
// reads `pending` with `unreviewed_fix`); else null. The review that held is the one the work's view names.
function handMergedFix(t, byId) {
  const r = t.review, f = r && r.state === 'pending' && r.unreviewed_fix ? byId.get(r.unreviewed_fix) : null, R = f ? byId.get(r.review_id) : null;
  return f && R && R.state === 'done' && f.integration && f.integration.state === 'merged' ? f : null;
}

// -> the summary object. `a`: { runId, all (every task row), byId, tasks (the run's tasks that are not cancelled), shouldFix: [{ id, n }], integrates, extra }.
// `extra` (read by the caller): { spawned, cost_usd, unpriced, missing: [what could not be read] }.
// The workers' cost is what their substrates reported: a Codex worker reports tokens, not dollars, so it is no part of the sum (null when every worker is Codex)
// and is counted apart. `ws`: worker rows or status worker entries.
function pricedCost(ws) {
  const rows = ws || [];
  const claude = rows.filter((w) => w.substrate !== 'codex');
  if (!claude.length && rows.length) return null;
  return claude.reduce((s, w) => s + (Number(w.cost_usd) || 0), 0);
}
// { workers, tokens, unrecorded? } of the Codex workers left out of the cost, or null when none. `unrecorded` is how many of those workers recorded no tokens, so `tokens` leaves them out
// (present only when there is one). Takes either the tally of worker-cost.cjs `unpriced` or this shape back from a record.
function notPriced(u) {
  if (!u || !(u.workers > 0)) return null;
  return { workers: u.workers, tokens: u.tokens != null ? u.tokens : (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0), ...(u.unrecorded > 0 ? { unrecorded: u.unrecorded } : {}) };
}
function summaryOf(a) {
  const { runId, all, byId, tasks, shouldFix = [], integrates, extra = {} } = a;
  const works = tasks.filter((t) => !isReview(t) && !t.repairs);
  const fixes = tasks.filter((t) => t.repairs);
  const conflictFixes = fixes.filter((t) => t.conflict_fix === true);
  const plainFixes = fixes.filter((t) => t.conflict_fix !== true);
  const rootIds = (list) => new Set(list.map((t) => (PW.rootOf(t, byId) || t).id));
  const notLanded = (t) => !!(t.integration && t.integration.state !== 'merged'); // a fix with a tree that is not on the branch is not how its work merged
  const viaFix = rootIds(plainFixes.filter((t) => !notLanded(t))), viaConflict = rootIds(conflictFixes.filter((t) => !notLanded(t)));
  const pastDefault = works.filter((t) => t.fix_past_default_cap > 0).length; // the task view says it, review or not (core review-state.cjs pastDefault)
  const isMerged = (t) => !!(t.integration && t.integration.state === 'merged');
  const merged = works.filter(isMerged);
  const planned = (t) => !t.follows_up && !!PW.policyOf(t, byId);
  const reviews = tasks.filter(isReview);
  // One verdict for each task a review covers: a review that handed back a verdict for each counts each, one overall verdict counts for every task it covers.
  const verdictOf = (t) => {
    const r = t.results, n = Math.max(1, Array.isArray(t.depends_on) ? t.depends_on.length : 1);
    if (!r || !r.executable || !(r.checks || []).some((c) => c && c.kind === 'verdict')) return Array(n).fill('unjudged');
    const per = require('../core/review-verdicts.cjs').mapOf(t);
    return per ? Object.values(per).map((v) => (v.verdict === 'holds' ? 'held' : 'refuted')) : Array(n).fill(r.passed ? 'held' : 'refuted');
  };
  const verdicts = reviews.flatMap(verdictOf);
  const notMerged = works.filter((t) => !isMerged(t)).map((t) => {
    const state = t.integration && t.integration.state;
    if (state && INTEGRATION_WHY.has(state)) return { id: t.id, why: state };
    const plan = PW.policyOf(t, byId);
    return { id: t.id, why: !plan ? 'no plan' : !plan.integrate ? 'plan merges nothing' : state || 'not integrated' };
  });
  // A done fix of merged work that did not land (its work is on the branch without it): not merged, with the integration's own state when it has one.
  const mergedRoots = new Set(merged.map((t) => t.id));
  const fixesLeft = plainFixes.concat(conflictFixes).filter((t) => t.state === 'done' && !t.follows_up && t.integration && t.integration.state !== 'merged' && mergedRoots.has((PW.rootOf(t, byId) || t).id))
    .map((t) => ({ id: t.id, why: t.integration && INTEGRATION_WHY.has(t.integration.state) ? t.integration.state : 'not integrated' }));
  const cancelled = all.filter((t) => t.run_id === runId && t.state === 'cancelled' && !isReview(t) && !t.repairs).map((t) => ({ id: t.id, why: 'cancelled' }));
  const unreviewedFixes = works.map((t) => handMergedFix(t, byId)).filter(Boolean).map((f) => f.id);
  // A follow-up the orchestrator asked for that nothing answered (core follow-up-request.cjs), with the task on its branch that has not merged, when that is why it waits.
  const requestsOpen = reviews.flatMap((r) => RQ.list(r).filter((q) => q.run_id === runId && !RQ.answeredBy(all, r, q.root)).map((q) => [r, q])).map(([r, q]) => {
    const jt = byId.get(q.task_id), br = jt && jt.worktree && jt.worktree.branch;
    const blocker = br ? all.find((t) => t.run_id === runId && t.state !== 'cancelled' && !isReview(t) && t.worktree && t.worktree.branch === br && !(t.integration && t.integration.state === 'merged')) : null;
    return { review: r.id, task: q.task_id, root: q.root, ...(blocker ? { blocking_task_id: blocker.id } : {}) };
  });
  const by = (list) => new Set(list.map((t) => t.handoff && t.handoff.by).filter((x) => typeof x === 'string' && x));
  const builders = by(tasks.filter((t) => !isReview(t))), reviewers = by(reviews);
  return {
    works: works.length,
    planned_works: works.filter(planned).length,
    merged: { total: merged.length, planned: merged.filter(planned).length, follow_ups: merged.filter((t) => t.follows_up).length, other: merged.filter((t) => !planned(t) && !t.follows_up).length, via_fix: merged.filter((t) => viaFix.has(t.id)).length, via_conflict_fix: merged.filter((t) => viaConflict.has(t.id)).length },
    follow_ups: works.filter((t) => t.follows_up).map((t) => ({ id: t.id, state: t.state, merged: isMerged(t) })),
    fix_tasks: { fix: plainFixes.length, conflict: conflictFixes.length, ...(pastDefault ? { past_default_cap: pastDefault } : {}) }, // past_default_cap: works whose fixes went past belay's default hard cap (nobody set a cap)
    // tasks, not the rounds the plan counts (fix_eval and fix_run steps are rounds too)
    reviews: { held: verdicts.filter((v) => v === 'held').length, refuted: verdicts.filter((v) => v === 'refuted').length, unjudged: verdicts.filter((v) => v === 'unjudged').length },
    should_fix_open: { findings: shouldFix.reduce((s, x) => s + x.n, 0), tasks: shouldFix.map((x) => x.id), reviews: shouldFix.map((x) => x.review || null) }, // reviews: index-aligned with tasks, the review that raised each task's open findings (the id a follow-up request names); one id per task keeps a plain status call within its size bound
    not_merged: [...notMerged, ...fixesLeft, ...cancelled],
    ...(requestsOpen.length ? { follow_up_requests_open: requestsOpen } : {}), // asked for, never made: named here and in the closing text, never dropped
    ...(unreviewedFixes.length ? { unreviewed_fixes: unreviewedFixes } : {}), // fixes merged by hand with no review of their own: not among the held reviews

    agents: { builders: builders.size, reviewers: reviewers.size, spawned: extra.spawned != null ? extra.spawned : null },
    workers_cost_usd: extra.cost_usd != null ? Math.round(extra.cost_usd * 100) / 100 : null, // the workers' cost; the orchestrator's is written when the run ends
    ...(notPriced(extra.unpriced) ? { workers_not_priced: notPriced(extra.unpriced) } : {}), // Codex workers report tokens, not dollars: left out of the cost above and counted here
    ...(extra.missing && extra.missing.length ? { unread: extra.missing } : {}),
    plan_merges: integrates,
    ...(extra.merge_checks && extra.merge_checks.changes > 0 ? { merge_checks: { changes: extra.merge_checks.changes, removed: extra.merge_checks.removed, note: extra.merge_checks.text, last: extra.merge_checks.last } } : {}), // changed during the run: the count, what was removed and the last reason (merge-checks-log.cjs doneNote)
  };
}

// A list of ids as the line writes it: the ids whole (up to k), or the shortest prefixes (at least 4 characters) that tell the shown ones apart, so the line never
// shows two equal names ("billable", "billable"). null: nothing to show.
function idsText(list, k, mode, allIds = list) {
  if (!k || !list.length) return null;
  const shown = list.slice(0, k);
  let names = shown;
  if (mode === 'pre') {
    // A prefix is shown only if it names one task among ALL the run's tasks (an id that is shown whole is its own name); otherwise the ids are left out and the counts stand.
    const longest = Math.max(...shown.map((x) => x.length));
    names = null;
    for (let n = 4; n <= longest && !names; n += 1) {
      const ps = shown.map((x) => x.slice(0, n));
      if (ps.every((p, i) => p.length === shown[i].length || allIds.filter((a) => a.startsWith(p)).length === 1)) names = ps;
    }
    if (!names) return null;
  }
  return names.join(', ') + (list.length > k ? ` +${list.length - k}` : '');
}

// -> the wake body: the first of the stages, fullest first, that fits. `opts.ref` is the short form of the done key, so a line can be matched to the record
// `status` returns; `opts.pointer: false` (the record could not be written) leaves the pointer out, since there is nothing to see.
function textOf(s, { own, sha, checks, integrates, finished = 0, ref = null, pointer = true, allIds = null }) {
  const m = s.merged;
  const how = [];
  if (m.planned) how.push(`${m.planned} planned`);
  if (m.follow_ups) how.push(plural(m.follow_ups, 'follow-up'));
  if (m.other) how.push(`${m.other} other`);
  const via = [];
  if (m.via_fix) via.push(`${m.via_fix} fix`);
  if (m.via_conflict_fix) via.push(`${m.via_conflict_fix} conflict fix`);
  const nm = s.not_merged.filter((x) => x.why !== 'plan merges nothing');
  const byLabel = new Map();
  for (const x of nm) byLabel.set(labelOf(x.why), (byLabel.get(labelOf(x.why)) || 0) + 1);
  const sf = s.should_fix_open;
  const ag = s.agents;
  const spawned = ag.spawned != null ? String(ag.spawned) : `${ag.builders + ag.reviewers}+`;
  const np = s.workers_not_priced ? s.workers_not_priced.workers : 0;
  const cost = s.workers_cost_usd != null ? `, workers $${s.workers_cost_usd.toFixed(2)}${np ? ` + ${np} Codex not priced` : ''}` : np ? `, workers not priced (${np} Codex)` : ', cost unread';
  const rv = s.reviews;
  const mcN = s.merge_checks ? s.merge_checks.changes : 0, mcRemoved = s.merge_checks ? s.merge_checks.removed : 0;
  const nmIds = nm.map((x) => x.id);
  const must = (ids) => {
    let t = '';
    if (nm.length) t += ` Unmerged ${nm.length}${ids.labels === false ? '' : ` (${[...byLabel].map(([l, n]) => `${l} ${n}`).join(', ')})`}.`;
    if (sf.tasks.length) t += ` Should-fix ${sf.findings} on ${sf.tasks.length}.`;
    if (s.follow_up_requests_open) t += ` Follow-up requested ${s.follow_up_requests_open.length}${s.follow_up_requests_open[0].blocking_task_id ? ` (waits on ${s.follow_up_requests_open[0].blocking_task_id})` : ''}.`; // asked for and not made: never dropped
    if (s.unreviewed_fixes) t += ` Unreviewed fix ${s.unreviewed_fixes.length}.`; // a fix merged with no review of its own: never dropped
    if (finished) t += ` Halted ${finished}.`;
    if (mcRemoved) t += ` Merge checks removed ${mcRemoved}.`; // a removal is never dropped
    const idList = [];
    const every = allIds || [...nmIds, ...sf.tasks];
    const u = idsText(nmIds, ids.k, ids.mode, every), f = idsText(sf.tasks, ids.k, ids.mode, every);
    if (u) idList.push(`unmerged ${u}`);
    if (f) idList.push(`should-fix ${f}`);
    return t + (idList.length ? ` Ids: ${idList.join('; ')}.` : '');
  };
  const heads = integrates
    ? (o) => [`belay: implementation done: ${plural(m.total, 'work')} merged${o.detail ? ` (${how.join(', ')})` : ''}${o.branch ? ` into ${own}` : ''} at ${sha}, ${checks}.`,
      `belay: implementation done: ${plural(m.total, 'work')} merged at ${sha}.`, `belay: implementation done: ${plural(m.total, 'work')} merged.`, `belay: done: ${m.total} merged.`][o.head]
    : (o) => [`belay: implementation done: ${plural(s.planned_works, 'planned work')} done; the plan merges nothing.`, `belay: implementation done: ${plural(s.planned_works, 'planned work')} done; the plan merges nothing.`,
      `belay: implementation done: ${plural(s.planned_works, 'planned work')} done.`, `belay: done: ${s.planned_works} planned.`][o.head];
  const tailOf = (lostAny) => (lostAny && pointer ? ` See status last_done${ref ? ` #${ref}` : ''}.` : '');
  const draft = (o) => {
    let t = heads(o);
    if (o.via && via.length) t += ` Merged via ${via.join(', ')}.`;
    t += must({ ...o.ids, labels: o.labels });
    if (o.rounds) t += ` Fix tasks ${s.fix_tasks.fix}, conflict ${s.fix_tasks.conflict}${s.fix_tasks.past_default_cap ? `, ${plural(s.fix_tasks.past_default_cap, 'work')} past the default cap` : ''}. Reviews ${rv.held} held, ${rv.refuted} refuted${rv.unjudged ? `, ${rv.unjudged} unjudged` : ''}.`;
    if (o.mc !== false && mcN && !mcRemoved) t += ` Merge checks changed ${mcN}x.`;
    if (o.agents) t += ` Agents ${spawned} (${plural(ag.builders, 'builder')}, ${plural(ag.reviewers, 'reviewer')})${cost}.`;
    return t;
  };
  const most = Math.max(nm.length, sf.tasks.length);
  const lost = (o) => o.agents === false || o.rounds === false || o.detail === false || o.via === false || (o.mc === false && mcN > 0 && !mcRemoved) || o.head > 0 || o.labels === false || (most > 0 && (!o.ids.k || o.ids.k < Math.min(3, most)));
  const full = { ids: { k: 3, mode: 'full' }, head: 0, branch: true, detail: true, via: true, rounds: true, agents: true };
  const bare = { ...full, branch: false, agents: false, rounds: false, detail: false, via: false };
  // Each stage drops one more thing: the branch, agents and cost, fix tasks and reviews, the split, how the works merged; then the ids (whole, then the shortest
  // prefixes that stay distinct, fewer of them, none); last the head's checks and head, and only then a count could be at risk, which the test of the worst case rules out.
  const stages = [full, { ...full, branch: false }, { ...full, branch: false, agents: false }, { ...full, branch: false, agents: false, rounds: false },
    { ...full, branch: false, agents: false, rounds: false, detail: false }, bare,
    { ...bare, ids: { k: 3, mode: 'pre' } }, { ...bare, ids: { k: 2, mode: 'pre' } }, { ...bare, ids: { k: 1, mode: 'pre' } }, { ...bare, ids: { k: 0, mode: 'pre' } },
    { ...bare, ids: { k: 0, mode: 'pre' }, head: 1 }, { ...bare, ids: { k: 0, mode: 'pre' }, head: 2 }, { ...bare, ids: { k: 0, mode: 'pre' }, head: 3 },
    { ...bare, ids: { k: 0, mode: 'pre' }, head: 3, labels: false }].map((o, i) => (i < 3 ? o : { ...o, mc: false })); // the count of changes goes after the branch and the agents and before the rest; the removal count is never dropped; the last stage keeps the unmerged count and drops its split by reason
  for (const o of stages) {
    const t = draft(o) + tailOf(lost(o));
    if (bytes(t) <= BODY_MAX) return t;
  }
  return draft(stages[stages.length - 1]) + tailOf(true);
}


// The facts the task rows do not hold, read once when the done wake is sent: the workers this run spawned and what they cost. The orchestrator's own cost is written when
// the run ends (cmd-agents.cjs), so it is not here. A read that fails is named in `missing`, never read as zero.
async function extraOf(core, runId) {
  const extra = { missing: [] };
  try {
    const ws = (((await core.worker.list({})) || {}).workers || []).filter((w) => w.run_id === runId);
    extra.spawned = ws.length;
    extra.cost_usd = pricedCost(ws);
    extra.unpriced = require('../core/worker-cost.cjs').unpriced(ws);
  } catch { extra.missing.push('workers'); }
  try { // the merge checks' changes (merge-checks-log.cjs): none for a run that never changed them
    const L = require('../core/merge-checks-log.cjs');
    const since = L.lifeStartOf((((await core.run.get({})) || {}).epochs) || []); // this life's receipts only
    const evs = (((await core.memory.events({ kinds: [L.KIND], run_id: runId })) || {}).events || []).filter((e) => Number(e.written_at) >= since).map((e) => { try { return L.parse(e); } catch { return null; } }).filter(Boolean);
    extra.merge_checks = L.doneNote(evs);
  } catch { extra.missing.push('merge_checks'); }
  return extra;
}

module.exports = { summaryOf, textOf, extraOf, idsText, handMergedFix, pricedCost, BODY_MAX };
