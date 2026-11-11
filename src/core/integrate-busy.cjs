'use strict';
// integrate-busy.cjs — a second merge into a branch while one runs is refused (the branch lock, never two merges); the refusal names the one that
// runs: its integration row, who started it (a plan step or a caller) and its tasks. A caller's integrate and the plan's integrate step meet here.

const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const G = require('./git.cjs');

// -> the error to throw for `e`: the same refusal with the running merge named when `e` is the branch lock's E_BUSY, else `e` itself.
function named(E, e, repo, into) {
  if (!e || e.code !== 'E_BUSY' || !e.detail || typeof e.detail.key !== 'string' || !e.detail.key.startsWith('integrate:')) return e;
  const run = rows.currentAll(E.store, 'integration').filter((r) => r.state === 'merging' && r.into_branch === into && G.samePath(r.repo, repo)).pop();
  if (!run) return e;
  // The row lists the tasks carried on the branch from earlier merges beside the ones its call named: only the latter are what this merge is merging.
  const earlier = new Set(rows.currentAll(E.store, 'integration').filter((r) => r.id !== run.id && r.into_branch === into && G.samePath(r.repo, repo)).flatMap((r) => (r.merged || []).map((m) => m && m.task_id)));
  const mine = (run.task_ids || []).filter((id) => !earlier.has(id));
  const by = run.acted_by === 'policy' ? "the plan's integrate step" : 'an integrate call';
  const out = err('E_BUSY', `integration ${run.id} into ${into} is already running (started by ${by}, tasks ${mine.join(', ')}); nothing was done, and a second merge is never started: wait for it to end and read its result with task_list, passing those task ids (that answer carries the integration id; the compact rows of a full listing leave it out)`,
    { ...e.detail, running_integration: run.id, started_by: run.acted_by === 'policy' ? 'policy' : 'caller', task_ids: mine });
  return out;
}

module.exports = { named };
