'use strict';
// commit-fix.cjs — the task a plan makes when a done hand-back left its work uncommitted (the `fix_commit` step), told by its own origin: a policy step wrote its first
// version for a task (not for an integration), and it answers no review. The ask of an original work is a fix round, as before. The ask of a FIX is not one: the round is the
// fix it completes, so it counts toward neither max_fix_rounds nor fix_hard_cap. The one place the counters (core task.create, the derived review, the plan's rounds) agree.

const noAnswers = (a) => !(Array.isArray(a) && a.length);

// On a task.list row (`policy_made`, `made_for`).
const isCommitFix = (t) => !!t && !!t.repairs && t.policy_made === true && !!t.made_for && t.made_for.table === 'task' && !t.follows_up && noAnswers(t.answers);
// The ask already written for task `id` and not cancelled, or null.
const askFor = (tasks, id) => (tasks || []).find((t) => isCommitFix(t) && t.made_for.id === id && t.state !== 'cancelled') || null;
// A commit fix of a fix: the task it was made for repairs another.
const isFixAsk = (t, byId) => isCommitFix(t) && !!(byId.get(t.made_for.id) || {}).repairs;

// The same from the store, whose rows carry no `made_for`: -> the Set of ids of the commit fixes made for a fix. `taskOf(id)` -> that task's current row.
function fixAskIds(store, taskOf) {
  const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };
  let made;
  try { made = store.p('SELECT t.id AS id, t."trigger" AS trig, t.answers AS answers FROM task t JOIN (SELECT id, MIN(seq) AS m FROM task GROUP BY id) x ON t.seq = x.m WHERE t.acted_by = \'policy\' AND t.repairs IS NOT NULL').all(); } catch { return new Set(); }
  return new Set(made.filter((r) => { const trig = parse(r.trig); return !!trig && trig.table === 'task' && noAnswers(parse(r.answers)) && !!(taskOf(trig.id) || {}).repairs; }).map((r) => r.id));
}

// Whether the open claim (policy-stamp.cjs) is about to write one: the step's trigger is a fix.
const claimAsksFix = (claim, taskOf) => !!claim && claim.step === 'fix_commit' && claim.trigger_table === 'task' && !!(taskOf(claim.trigger_id) || {}).repairs;

module.exports = { isCommitFix, askFor, isFixAsk, fixAskIds, claimAsksFix };
