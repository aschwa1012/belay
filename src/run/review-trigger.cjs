'use strict';
// review-trigger.cjs — the claim key of a plan step that acts on one work through a review (integrate, fix, follow_up). A step's claim is unique
// per (step, trigger): a review that judged one task is the trigger itself, as it always was, so one work has one such claim. A review that judged
// several tasks (the orchestrator made it, depends_on naming each) would give all of them one key, so only the first work would be taken; its
// trigger is the work's own row at the review's seq instead: one claim per covered work, stable for as long as the review row is.
// Pure: rows in, an answer out.

const RV = require('../core/review-verdicts.cjs');

const arr = (v) => (Array.isArray(v) ? v : []);
const tref = (t) => ({ table: 'task', id: t.id, seq: Number(t.seq) || 0 });

// A review over several tasks.
const many = (R) => arr(R && R.depends_on).length > 1;

// The trigger of a step on work `x` (a root work) through review `R`.
const trigger = (R, x) => (many(R) ? { table: 'task', id: x.id, seq: Number(R.seq) || 0 } : tref(R));

// How many fixes lie between a task and its work along the chain each fix depends on (the work is 0): a fix depends on the task it was made from.
function depth(t, byId) {
  let n = 0;
  for (let cur = t; cur && cur.repairs && n < 100; n += 1) {
    const from = byId.get(arr(cur.depends_on)[0]);
    cur = from && from.id !== cur.id ? from : byId.get(cur.repairs);
  }
  return n;
}

// The member of `R.depends_on` that judged work `x`: the work itself or one of its fixes (the newest). `rootOf(task)` is the plan's root of a task.
const judgedOf = (R, x, byId, rootOf) => {
  const under = arr(R && R.depends_on);
  // The newest member that roots to the work, by how it was made, never by the seq of its current row (any later row on a task, an amend or a worktree record,
  // moves that): a fix is made after what it fixes, so depth along the fix chain is creation order. Siblings at one depth fall back to the row seq.
  const mine = under.map((d) => byId.get(d)).filter((t) => t && rootOf(t, byId).id === x.id).sort((a, b) => depth(b, byId) - depth(a, byId) || (Number(b.seq) || 0) - (Number(a.seq) || 0));
  return mine.length ? mine[0].id : under[0] || null;
};

// Whether a review over several tasks has should-fix findings that concern work `x` (finding-scope.cjs): the follow-up step is due for a work only when it does.
const shouldFix = (f) => !!f && typeof f === 'object' && !Array.isArray(f) && typeof f.severity === 'string' && f.severity.toLowerCase().replace(/[\s_-]/g, '') === 'shouldfix';
function shouldFixFor(R, x, byId, rootOf) {
  const view = viewOf(R, x, byId, rootOf);
  const v = RV.checkOf(view);
  const findings = v && v.detail && Array.isArray(v.detail.findings) ? v.detail.findings : [];
  const covered = arr(R.depends_on).map((id) => byId.get(id)).filter(Boolean);
  const mine = byId.get(judgedOf(R, x, byId, rootOf));
  if (!mine) return true;
  return require('../core/finding-scope.cjs').scope(findings, covered, mine, !!(v && v.detail && v.detail.scoped_to)).findings.some(shouldFix);
}

// The review as it reads for work `x`: its own verdict and findings when the reviewer handed back one for each task (review-verdicts.cjs), else the review itself.
const viewOf = (R, x, byId, rootOf) => (many(R) ? RV.viewFor(R, judgedOf(R, x, byId, rootOf), byId) : R);

module.exports = { many, trigger, judgedOf, viewOf, shouldFixFor, tref };
