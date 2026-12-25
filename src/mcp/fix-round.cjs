'use strict';
// fix-round.cjs — what a work task's row says once a fix round has happened: the newest refutation of the work (the review's id and its
// findings, each cut short) and the newest fix that repairs it (id, state, and its hand-back's time and summary), so the orchestrator reads
// what was refuted and where the work stands from the work's own row. Pure: the core's rows in, one small object out; a task no review
// refuted, or with no fix, gets nothing.

const cut = (v, n) => (typeof v === 'string' && v.length > n ? `${v.slice(0, n - 1)}…` : v);
const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);
const refutedReview = (t) => {
  const v = t && t.results && Array.isArray(t.results.checks) ? t.results.checks.find((c) => c && c.kind === 'verdict') : null;
  return isReview(t) && t.state !== 'done' && t.state !== 'cancelled' && !!v && v.executable === true && v.passed === false;
};
const at = (t) => Number((t.handoff && t.handoff.at) || (t.results && t.results.evaluated_at) || 0);
const newest = (xs, f) => xs.reduce((a, b) => (a === null || f(b) >= f(a) ? b : a), null);

// -> { refuted: { review, findings }, fix: { id, state, handoff? } } or null.
function of(work, tasks) {
  if (!work || work.repairs || isReview(work)) return null;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const rootOf = (t) => { for (let n = 0; t.repairs && byId.has(t.repairs) && n < 100; n++) t = byId.get(t.repairs); return t.id; };
  const { isFixAsk } = require('../core/commit-fix.cjs'); // the ask to commit a fix is not a newer fix: the row keeps naming the fix and the refutation it answers
  const fixes = tasks.filter((t) => t.repairs && t.state !== 'cancelled' && !isReview(t) && rootOf(t) === work.id && !isFixAsk(t, byId));
  if (!fixes.length) return null;
  const chain = new Set([work.id, ...fixes.map((f) => f.id)]);
  // Every fix repairs the original work, so a later round is told by what it waits for: a fix that depends on another fix is newer than it, handed back or not.
  const fixIds = new Set(fixes.map((f) => f.id));
  const depth = (t, seen = new Set()) => (seen.has(t.id) ? 0 : 1 + Math.max(0, ...(t.depends_on || []).filter((d) => fixIds.has(d)).map((d) => depth(byId.get(d), new Set([...seen, t.id])))));
  // Siblings at one depth are told by creation order (the row's first version), never by hand-back time: a newer fix not yet handed back is still the newer.
  const fix = newest(fixes, (t) => depth(t) * 1e15 + (Number.isFinite(Number(t.created_seq)) ? Number(t.created_seq) : at(t)));
  // The refutation is the one this fix answers: the reviews recorded on it (`answers`), else, for a fix made without them (task_create {repairs}), the refuted reviews of the work or of one of its fixes that the fix depends on, last written before the fix was created (the core's answersOf, by seq). A merge fix answers none.
  // A review that gave a verdict for each of several tasks reads, for the task it is read for, as that task's own (the core's review-verdicts.cjs).
  const RV = require('../core/review-verdicts.cjs');
  const given = Array.isArray(fix.answers);
  const readFor = (t) => {
    if (!isReview(t) || t.state === 'cancelled') return null;
    for (const d of (t.depends_on || []).filter((x) => chain.has(x) && (given || (fix.depends_on || []).includes(x)))) { const v = RV.viewFor(t, d, byId); if (refutedReview(v)) return { review: t, view: v, task: d }; }
    return null;
  };
  const cands = tasks.filter((t) => (given ? fix.answers.includes(t.id) : Number(t.seq) < Number(fix.created_seq))).map(readFor).filter(Boolean);
  const hit = newest(cands, (c) => at(c.view));
  const out = {};
  if (hit) {
    const { findingLine } = require('../core/methods-task-fix.cjs'); // the core's reader of a finding: one source of truth
    const detail = (RV.checkOf(hit.view) || {}).detail || {};
    let fs = Array.isArray(detail.findings) ? detail.findings : [];
    // One overall verdict over several tasks: the findings that name only another task's files are left out, as the core's fix spec leaves them out (finding-scope.cjs). A review with a map is scoped by viewFor.
    if (!RV.mapOf(hit.review) && (hit.review.depends_on || []).length > 1 && byId.get(hit.task)) fs = require('../core/finding-scope.cjs').scope(fs, hit.review.depends_on.map((d) => byId.get(d)).filter(Boolean), byId.get(hit.task), false).findings;
    const isObj = (f) => !!f && typeof f === 'object' && !Array.isArray(f);
    const text = (f) => cut(findingLine(isObj(f) ? { ...f, severity: undefined, clause: undefined } : f), 160); // severity and clause have fields of their own
    const summary = typeof detail.summary === 'string' && detail.summary.trim() ? cut(detail.summary.trim(), 160) : undefined;
    out.refuted = { review: hit.review.id, ...(summary ? { summary } : {}), findings: fs.slice(0, 5).map((f) => (isObj(f) ? { ...(f.severity ? { severity: f.severity } : {}), ...(f.clause ? { clause: cut(String(f.clause), 40) } : {}), note: text(f) } : text(f))), ...(fs.length > 5 ? { more: fs.length - 5 } : {}) };
  }
  const h = fix.handoff && typeof fix.handoff === 'object' ? fix.handoff : null;
  const summary = h && h.result && typeof h.result.summary === 'string' ? cut(h.result.summary, 200) : undefined;
  out.fix = { id: fix.id, state: fix.state, ...(h ? { handoff: { by: h.by, at: h.at, ...(summary ? { summary } : {}) } } : {}) };
  return out;
}

module.exports = { of };
