'use strict';
// integrate-busy.cjs — a second merge into a branch while one runs is refused (the branch lock, never two merges); the refusal names the one that
// runs: its integration row, who started it (a plan step or a caller) and its tasks. A caller's integrate and the plan's integrate step meet here.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const G = require('./git.cjs');

// -> the error to throw for `e`: the same refusal with the running merge named when `e` is the branch lock's E_BUSY, else `e` itself.
function named(E, e, repo, into) {
  if (!e || e.code !== 'E_BUSY' || !e.detail || typeof e.detail.key !== 'string' || !e.detail.key.startsWith('integrate:')) return e;
  // A `merging` row whose process is gone is a crash's leftover, not the merge that holds the lock now: it is not named (the plain refusal says less, and is true).
  const run = rows.currentAll(E.store, 'integration').filter((r) => r.state === 'merging' && r.into_branch === into && G.samePath(r.repo, repo) && require('./integration-state.cjs').stale(r) !== true).pop();
  if (!run) return e;
  // The row lists the tasks carried on the branch from earlier merges beside the ones its call named: only the latter are what this merge is merging.
  const earlier = new Set(rows.currentAll(E.store, 'integration').filter((r) => r.id !== run.id && r.into_branch === into && G.samePath(r.repo, repo)).flatMap((r) => (r.merged || []).map((m) => m && m.task_id)));
  const mine = (run.task_ids || []).filter((id) => !earlier.has(id));
  // Who holds the lane, said only as far as the row shows it. The plan's merge of these tasks is the plan's to finish, so nothing is needed from the caller for
  // them; the plan's re-check of a merge whose checks did not finish (its trigger is an integration row, as policy-rounds.cjs isRerunRow reads it) merges
  // nothing new; any other merge (an orchestrator's or the operator's call) is said as before.
  const plan = run.acted_by === 'policy';
  const recheck = plan && !!run.trigger && run.trigger.table === 'integration';
  const shown = mine.length ? mine : (run.task_ids || []);
  const by = recheck ? "the plan's re-check of a merge whose checks did not finish" : plan ? "the plan's integrate step" : 'an integrate call';
  // No wake is promised: which wakes follow a plan's merge depends on its outcome and the plan (a conflict with a fix round left, or failed checks with no fix step,
  // wake nobody; the last work's success raises the done wake), so the text says only what is true in every state: whose merge it is, and what is still the caller's.
  const note = recheck ? ' Nothing is needed from you for it; your own tasks still need your integrate after it ends: '
    : plan ? " These tasks are the plan's to merge, so nothing is needed from you for them; your own tasks not among them still need your integrate after it ends: " : '';
  const out = err('E_BUSY', `integration ${run.id} into ${into} is already running (started by ${by}, tasks ${(recheck ? shown : mine).join(', ')}); nothing was done, and a second merge is never started${note ? `.${note}` : ': wait for it to end and '}read its result with task_list, passing those task ids (that answer carries the integration id; the compact rows of a full listing leave it out)`,
    { ...e.detail, running_integration: run.id, started_by: run.acted_by === 'policy' ? 'policy' : 'caller', task_ids: recheck ? shown : mine });
  return out;
}

module.exports = { named };
