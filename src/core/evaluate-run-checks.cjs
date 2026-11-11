'use strict';
// evaluate-run-checks.cjs — the run's merge checks, run when a task is evaluated in a tree that already holds the integration head.
//
// A conflict, checks or merge-fix round has the builder merge `belay/integrate/<run>` into its tree. Its hand-back is then evaluated on the merged work,
// so a check the run's merge checks name (a stale pin, say) is found there, as a normal failed evaluation for that builder, before any merge.
// The two cases are told apart by git: the run's integration branch has merged work on it (an integration row of the run into it lists a merged task), and
// the tree's HEAD contains that branch's tip. An ordinary first hand-back, in a tree cut before the merge, does not contain the tip: nothing is added, and
// that evaluation costs what it did. A review task is judged by its verdict only and is never given them. A merge check a task's own commands already cover
// (the same command, or a `node --test` run naming its files: check-dedup.cjs coveredBy) is not run twice. Each added command is a check marked `run_level`.

const rows = require('./rows.cjs');
const G = require('./git.cjs');
const CD = require('./check-dedup.cjs');
const RMC = require('./run-merge-checks.cjs');

// -> the acceptance to run: the task's own, with the run's merge checks appended when they apply; the same object when they do not.
async function acceptanceFor(E, task, worktree) {
  let acc = task.acceptance;
  if (!task.run_id || !worktree || (acc && acc.verdict === true)) return acc;
  const checks = RMC.of(E, task.run_id);
  // A command this task dropped as covered by the run's checks runs here again when the current checks no longer cover it.
  const back = (acc && Array.isArray(acc.covered_by_run_checks) ? acc.covered_by_run_checks : []).filter((d) => d && Array.isArray(d.argv) && !checks.some((c) => CD.coveredBy(d, c)));
  if (back.length) acc = { ...acc, commands: [...(Array.isArray(acc.commands) ? acc.commands : []), ...back] };
  if (!checks.length) return acc;
  const branch = `belay/integrate/${task.run_id}`;
  const merged = rows.currentAll(E.store, 'integration').some((r) => r.run_id === task.run_id && r.into_branch === branch && Array.isArray(r.merged) && r.merged.length > 0);
  if (!merged) return acc;
  const tip = await G.run(worktree, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  if (!tip.ok) return acc;
  const holds = await G.run(worktree, ['merge-base', '--is-ancestor', tip.stdout.trim(), 'HEAD']);
  if (!holds.ok) return acc;
  const own = acc && Array.isArray(acc.commands) ? acc.commands : [];
  const extra = checks.filter((c) => !own.some((o) => o && Array.isArray(o.argv) && CD.coveredBy(c, o)));
  if (!extra.length) return acc;
  return { ...(acc || {}), commands: [...own, ...extra.map((c) => ({ argv: c.argv, ...(c.cwd ? { cwd: c.cwd } : {}), ...(c.timeout_ms ? { timeout_ms: c.timeout_ms } : {}), run_level: true }))] };
}

module.exports = { acceptanceFor };
