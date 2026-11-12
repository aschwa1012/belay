'use strict';
// review-verdicts.cjs — a verdict for each task a review covers. A review over several tasks may hand back `result.verdicts: { <task id>: { verdict:
// 'holds' | 'refuted', summary?, findings? } }`, one entry for every covered task; verdict.cjs checks the form and keeps the map on the verdict check's
// detail (`detail.verdicts`). A result with one overall `verdict` means that verdict for every covered task, as before, and has no map. Pure: rows in.

const checkOf = (r) => ((r && r.results && Array.isArray(r.results.checks)) ? r.results.checks : []).find((c) => c && c.kind === 'verdict') || null;
const mapOf = (r) => { const c = checkOf(r); const m = c && c.detail && c.detail.verdicts; return m && typeof m === 'object' && !Array.isArray(m) ? m : null; };

// The form a reviewer handed back, checked against the covered ids -> { map } or { error } (the reason the review is not judged).
function parse(given, covered, maxFindings) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) return { error: `result.verdicts must be an object with one entry for each of the ${covered.length} tasks under review (${covered.join(', ')})` };
  const unknown = Object.keys(given).filter((k) => !covered.includes(k));
  const missing = covered.filter((id) => !(id in given));
  if (unknown.length || missing.length) return { missing, unknown, bad: [], error: `result.verdicts must name each task under review once${missing.length ? `; it has no verdict for ${missing.join(', ')}, so those tasks are not judged` : ''}${unknown.length ? `; ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not under review` : ''}` };
  const map = {};
  for (const id of covered) {
    const v = given[id];
    if (!v || typeof v !== 'object' || Array.isArray(v) || (v.verdict !== 'holds' && v.verdict !== 'refuted')) return { missing: [], unknown: [], bad: [id], error: `result.verdicts[${id}].verdict must be 'holds' or 'refuted'` };
    map[id] = { verdict: v.verdict, ...(typeof v.summary === 'string' && v.summary.trim() ? { summary: v.summary } : {}), findings: Array.isArray(v.findings) ? v.findings.slice(0, maxFindings) : [] };
  }
  return { map };
}

// The top-level findings beside the map that concern task `id`, path-scoped by finding-scope.cjs: a finding with no path, or a path no covered task owns,
// goes to every covered task, so none is dropped. `lookup` (a function or a Map from task id to row) gives the covered rows; without it every task carries all of them.
function topFor(r, id, lookup) {
  const c = checkOf(r);
  const top = c && c.detail && Array.isArray(c.detail.top_findings) ? c.detail.top_findings : [];
  if (!top.length) return [];
  const get = typeof lookup === 'function' ? lookup : (lookup && typeof lookup.get === 'function' ? (k) => lookup.get(k) : () => null);
  const covered = (Array.isArray(r.depends_on) ? r.depends_on : []).map((d) => get(d)).filter(Boolean);
  return require('./finding-scope.cjs').scope(top, covered, get(id) || { id }).findings;
}

// The review as it reads for covered task `id`: its state, verdict and findings are that task's own. A review with no map (one covered task, or one overall
// verdict) is returned as it is. A task the map does not name (it cannot be, once judged) reads as not judged. The row's id, seq and results are kept.
function viewFor(r, id, lookup) {
  const map = mapOf(r);
  if (!map || !r || r.state === 'cancelled') return r;
  // A held task reads as done only while the review stands as judged: the row is released, its verdicts are not stale and the evaluation is the one of the latest hand-back.
  // A review being judged again (assigned), amended after judging, or not yet evaluated credits no task; it keeps the row's own state, so the task reads pending.
  const current = r.state === 'released' && !(r.results && r.results.stale) && Number(r.results.evaluated_at) >= Number(r.handoff && r.handoff.at);
  const v = map[id];
  const top = topFor(r, id, lookup);
  const checks = r.results.checks.map((c) => {
    if (!c || c.kind !== 'verdict') return c;
    if (!v) return { ...c, executable: false, passed: false, detail: { ...c.detail, reason: `the review has no verdict for ${id}` } };
    return { ...c, executable: true, passed: v.verdict === 'holds', detail: { ...c.detail, verdict: v.verdict, summary: v.summary || c.detail.summary, findings: top.concat(v.findings), scoped_to: id } };
  });
  const holds = !!v && v.verdict === 'holds';
  return { ...r, state: holds && (current || r.state === 'done') ? 'done' : (r.state === 'done' ? 'released' : r.state), results: { ...r.results, passed: holds, checks } };
}

// A review that judged each of several tasks is `released` when it refuted one; the orchestrator's own evaluation of its latest hand-back (no trigger) counts as the plan's.
const byHand = (t) => !!(t && t.results && t.state === 'released' && mapOf(t) && !t.results.stale && t.handoff && Number(t.results.evaluated_at) >= Number(t.handoff.at));

module.exports = { parse, mapOf, viewFor, checkOf, byHand };
