'use strict';
// step-wait.cjs — a plan step that met a TEMPORARY refusal waits and is retried, as a step already waits for a busy worker (policy-steps-run.cjs busyOutcome):
// the step ends `skipped` with an E_NOT_NOW row, its claim is reopened and the step retaken. The list is short and keyed on the refusal's code and detail flags
// (core/tree-lease.cjs), never on message text; every refusal not on it is an exception as before.
//   tree_occupied  the task's tree is a worker's folder (a shared reviewer launched in it, a worker handed back there) that will leave it
//   tree_leased    the tree has one work lease at a time, and its holder will release it
// Left off, because nothing clears them by themselves: E_SELF_REVIEW (a worker never judges its own work), E_FILES_OVERLAP (a rule of the plan's rows),
// E_FIX_ROUNDS and fix_notice (the cap), a dead or stopped worker, a tree removed, E_PAUSED (already a skip of its own).
// The step wrote its task (a fix, a re-review) before it tried to hand it over: the wait row names that task, and the retake hands over the SAME one.

const REFUSALS = [
  { flag: 'tree_occupied', clears: 'the worker in the tree leaves it' },
  { flag: 'tree_leased', clears: 'the lease on the tree is released' },
];
// The steps that hand a task they wrote to a worker, and may wait for the tree it works in.
const STEPS = new Set(['fix', 'fix_conflict', 'fix_checks', 're_review']);
const ROW = /^E_NOT_NOW: the tree of (\S+) is held \((tree_occupied|tree_leased)(?:: (?:worker (\S+?)(?=[;)])|a worker))?[^)]*\); task (\S+) is written and is handed over once it clears/;
const clean = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f)]+/g, ' ').trim().slice(0, n);

const kindOf = (e) => (e && e.code === 'E_PRECONDITION' && e.detail && typeof e.detail === 'object' ? REFUSALS.find((r) => e.detail[r.flag] === true) || null : null);
// The step's end for a temporary refusal of the assignment of `taskId` (null for any other refusal, or a step not on the list).
function outcomeFor(c, e, taskId) {
  const k = c && STEPS.has(c.step) ? kindOf(e) : null;
  if (!k) return null;
  const who = e.detail.holder ? `worker ${clean(e.detail.holder, 60)}` : 'a worker';
  return { outcome: 'skipped', error: `E_NOT_NOW: the tree of ${clean(e.detail.task_id || taskId, 60)} is held (${k.flag}: ${who}; it clears when ${k.clears}); task ${taskId} is written and is handed over once it clears; the claim is reopened and the step retaken` };
}
const waitOf = (row) => { const m = row && row.outcome === 'skipped' ? ROW.exec(row.error || '') : null; return m ? { tree_task: m[1], flag: m[2], holder: m[3] || null, task: m[4] } : null; }; // holder: the worker the row names as holding the tree, or null
const sameKey = (s, step, t) => s.step === step && s.trigger_table === t.table && s.trigger_id === t.id && (Number(s.trigger_seq) || 0) === (Number(t.seq) || 0);
// The fix task a merge-side step (fix_conflict, fix_checks) already wrote and has not yet been answered for, found by facts no later write changes: the task's own row
// (it repairs the work, was first written by a policy step, answers no review, is a conflict fix or not as the step is, is not cancelled) and the step log (no ended step names it as
// its row_ref). Whatever the step's last row says, and whoever holds the fix now. -> the task row, or null.
const MERGE_SIDE = new Set(['fix_conflict', 'fix_checks']);
// It must be unanswered and made for THIS integration: the task's `made_for` (the trigger its first version was written under, which no later write clears) names it.
function writtenFix(tasks, steps, rootId, step, integrationId = null) {
  if (!MERGE_SIDE.has(step)) return null;
  const named = new Set((steps || []).filter((s) => s.outcome !== 'skipped' && /^task:/.test(s.row_ref || '')).map((s) => s.row_ref.slice(5)));
  const inFlight = (steps || []).some((s) => s.outcome === 'started' && s.task_id === rootId && (s.step === 'fix_commit' || s.step === 'fix_eval' || s.step === 'fix_run')); // a step that is writing a fix of its own
  if (inFlight) return null;
  const mine = (tasks || []).filter((t) => t.repairs === rootId && t.policy_made === true && t.state !== 'cancelled' && !(Array.isArray(t.answers) && t.answers.length) && (t.conflict_fix === true) === (step === 'fix_conflict') && !named.has(t.id)
    && t.made_for && t.made_for.table === 'integration' && t.made_for.id === integrationId);
  return mine.length ? mine[mine.length - 1] : null;
}
// Whether a task is a merge-side fix, by its own durable origin and nothing else (never by being the one fix writtenFix returns): it repairs a work, was first written by a policy step
// for an integration (made_for), and answers no review. A merge fix of any integration, merged or not, named by a step or not.
const isMergeSideFix = (t) => !!t && !!t.repairs && t.policy_made === true && !!t.made_for && t.made_for.table === 'integration' && !(Array.isArray(t.answers) && t.answers.length);
// The retake reads it before the claim (the claim erases the step's row): policy-exec.cjs pass. A step off the list keeps what the old row says (a re-review's review is found by its state).
async function carry(c, readRows, tasks) {
  if (c.step === 'fix_commit') { const a = require('../core/commit-fix.cjs').askFor(tasks, c.trigger.id); return a ? { ...c, waitFix: a.id } : c; } // put back between the ask's write and its hand-over (a shutdown): the same ask, never a second one
  if (!STEPS.has(c.step)) return c;
  const rows = await readRows();
  const w = writtenFix(tasks, rows, c.task_id, c.step, c.trigger.id);
  if (w) return { ...c, waitFix: w.id };
  const row = rows.filter((s) => sameKey(s, c.step, c.trigger) && waitOf(s)).pop();
  return row ? { ...c, waitFix: waitOf(row).task } : c;
}
// For the round count (policy-rounds.cjs mergeAction): the fix a merge-side step wrote and could not hand over is its round already, while the step has no ended claim: neither a
// second round nor the cap. An exception, or any claim that ended, is not a wait and reads as before.
function waitingFix(rf, step, integrationId, rootId) {
  if (rf.steps.some((s) => s.step === step && s.trigger_table === 'integration' && s.trigger_id === integrationId && !(s.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(s.error || '')))) return null;
  return writtenFix(rf.tasks, rf.steps, rootId, step, integrationId);
}

module.exports = { isMergeSideFix, REFUSALS, STEPS, kindOf, outcomeFor, waitOf, carry, writtenFix, waitingFix };
