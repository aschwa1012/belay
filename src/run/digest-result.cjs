'use strict';
// digest-result.cjs — what a policy step came to, for the digest line (ADR 0074 amendment 14). A step row says only that it finished
// (`done`); the fact the orchestrator needs is in the row the step made or acted on: the review's verdict, the integration's checks. The
// text comes from those rows and nothing else. A fact that is not recorded (a review with no verdict yet, a row that cannot be read) is
// said as what is known, or left out so the line keeps the step's own outcome. It never guesses a result.

const RW = require('./review-wake.cjs');
const { displayId } = require('./display-id.cjs');

const REVIEWS = new Set(['review', 're_review', 'reask']);
const HANDED = { fix: '', fix_eval: 'failed evaluation ', fix_run: 'failed run ', fix_commit: 'uncommitted work ', fix_conflict: 'conflict ', fix_checks: 'failed checks ' }; // what was handed to the builder
const idOf = (ref, kind) => { const m = new RegExp(`^${kind}:(.+)$`).exec(String(ref || '')); return m ? m[1] : null; };
// A command as a name: its first three words, and for `node --test ...` the test files (their last path part, two at most), which the first three never reach.
function nameOf(argv) {
  if (!Array.isArray(argv)) return '?';
  if (argv[0] === 'node' && argv.includes('--test')) {
    const files = argv.slice(1).filter((a, i, all) => !String(a).startsWith('-') && all[i - 1] !== '--require' && all[i - 1] !== '-r').map((a) => String(a).split(/[\\/]/).pop());
    return `node --test${files.length ? ` ${files.slice(0, 2).join(' ')}${files.length > 2 ? ` +${files.length - 2}` : ''}` : ''}`;
  }
  return argv.slice(0, 3).join(' ');
}
const cmdOf = (c) => `${nameOf(c.argv)}${c.exit_code != null ? ` exit ${c.exit_code}` : ''}`;

function reviewText(row, r) {
  const f = RW.reviewOf(row);
  if (!f) return `${r.step === 'reask' ? 'asked again' : 'assigned'}${r.worker_id ? ` to ${r.worker_id}` : ''}, no verdict recorded yet`;
  const n = [f.blocking.n ? `${f.blocking.n} blocking` : '', f.should_fix.n ? `${f.should_fix.n} should-fix` : ''].filter(Boolean);
  if (f.verdict === 'holds') return `holds${n.length ? `, ${n.join(', ')}` : ''}${f.tree_changed ? ', tree changed' : ''}`;
  return `refuted${f.tree_changed ? ', tree changed' : ''}, ${f.blocking.n} blocking, ${f.should_fix.n} should-fix`;
}

function integrationText(i, taskId) {
  const failing = (Array.isArray(i.checks) ? i.checks : []).filter((c) => c && c.passed === false).map(cmdOf);
  if (i.state === 'conflict' && taskId && i.conflict && i.conflict.task_id && i.conflict.task_id !== taskId && Array.isArray(i.merged) && i.merged.some((m) => m && m.by_this_call === true && m.task_id === taskId)) return `merged; the merge then stopped at a conflict on ${i.conflict.task_id}`; // a work that landed before the conflict of another in the same merge
  if (i.state === 'conflict') { const files = i.conflict && Array.isArray(i.conflict.files) ? i.conflict.files.slice(0, 2).map((f) => RW.qPath(f, Infinity)).join(', ') : ''; return `conflict${files ? `: ${files}` : ''}`; }
  if (i.state === 'failed' || i.state === 'abandoned') return `${i.state}${i.error && i.error.message ? `: ${RW.q(i.error.message, Infinity)}` : ''}`;
  if (i.state === 'merging') return 'merge still running';
  if (i.state === 'evaluated' && i.passed === false) return `merged, checks failed${failing.length ? `: ${failing.join('; ')}` : ''}`;
  if (i.state === 'evaluated' && i.passed === true) return 'merged, checks passed';
  if (i.state === 'evaluated' || i.state === 'merged') return 'merged, no check result recorded';
  return null;
}

// A follow-up is given to the work's builder in the work's tree, or, when that builder could not take it, made in a tree of its own and said so.
function followUpText(row, id, r) {
  const base = `made follow-up ${displayId(id)}`;
  if (!row || !row.worktree) return base;
  if (row.worktree.inherited_from != null) return r.worker_id ? `${base}, given to ${r.worker_id} in the work's tree` : base;
  // the step's own, not one the orchestrator made first. The fact that the builder is gone comes first: the digest's short form cuts the end of the line, and the id is the long part.
  return r.worker_id && row.policy_made === true ? `builder ${r.worker_id} is gone: ${base} in its own tree` : `${base} in its own tree`;
}

// The work a review judges: its commits that break what is mechanical (results.commit_convention, a fact and never a failure), counted: "; 2 commits break the convention". '' when none or unknown.
async function conventionText(core, review) {
  try {
    const of = Array.isArray(review && review.depends_on) && review.depends_on.length === 1 ? review.depends_on[0] : null;
    const cc = of ? ((await core.task.get({ task_id: of })).results || {}).commit_convention : null;
    const n = cc ? Number(cc.count) : 0;
    return n > 0 ? `; ${n} commit${n === 1 ? '' : 's'} break${n === 1 ? 's' : ''} the convention` : '';
  } catch { return ''; }
}

// -> the result text of one finished step, or null (the line then shows the step's own outcome). Never throws.
async function resultOf(core, r) {
  if (!r || r.outcome !== 'done') return null;
  try {
    if (REVIEWS.has(r.step)) { const id = idOf(r.row_ref, 'task'); if (!id) return null; const row = await core.task.get({ task_id: id }); return reviewText(row, r) + await conventionText(core, row); }
    if (r.step in HANDED) return r.worker_id ? `${HANDED[r.step]}handed to ${r.worker_id}` : null;
    if (r.step === 'integrate') { const id = idOf(r.row_ref, 'integration'); return id ? integrationText(await core.integration.get({ id }), r.task_id) : null; }
    if (r.step === 'follow_up') { const id = idOf(r.row_ref, 'task'); return id ? followUpText(await Promise.resolve().then(() => core.task.get({ task_id: id })).catch(() => null), id, r) : null; } // an unreadable row keeps the plain line // the new task is the follow-up; the line already names the work it follows (`#seq follow_up <work>: ...`)
    if (r.step === 'build') return r.worker_id ? `given to ${r.worker_id}` : null;
    if (r.step === 'note_flaky') return 'flaky check noted';
    if (r.step === 'return') return r.worker_id ? `brought ${r.worker_id} back after the run had ended` : null;
    if (r.step === 'restart_silent') return r.worker_id ? `restarted ${r.worker_id}, running again` : null; // ADR 0074 amendment 17: the worker's row showed a new process, running and no longer silent
  } catch { /* unreadable: the line keeps the outcome */ }
  return null;
}

// Rows with `result` set on those of `rows` that `want(r)` accepts (the finished ones no digest has taken). Reads only, one lookup a step.
async function withResults(core, rows, want) {
  const out = [];
  for (const r of rows) {
    if (!want(r)) { out.push(r); continue; }
    const result = await resultOf(core, r);
    out.push(result ? { ...r, result } : r);
  }
  return out;
}

module.exports = { resultOf, withResults, cmdOf };
