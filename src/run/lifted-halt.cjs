'use strict';
// lifted-halt.cjs — a red head that a merge which ran no task check turned green. A merge made with `evaluate: false` and a passing check of its own can end `passed: true`
// while the check that failed on an earlier merge of the run's branch never ran again. The orchestrator may do that; what belay must not do is say "checks passed" for it.
// Read from integration rows only; the code does not know who made the merge, only that its checks were all run-level.

const CD = require('../core/check-dedup.cjs');
const began = (i) => Number(i.began_seq ?? i.seq);
const keyOf = (c) => CD.keyOf(c.argv, '');
const label = (argv) => CD.label(argv, 40).replace(/…/g, '...'); // ASCII: the wake line is one

// A later passing check is the failed one run again: the same command, a node --test run that names its files, or one the integration folded it into (`covered`).
const ranAgain = (c, k) => k && Array.isArray(k.argv) && k.passed === true
  && (CD.coveredBy(c, k) || (Array.isArray(k.covered) && k.covered.some((x) => x && Array.isArray(x.argv) && keyOf(x) === keyOf(c))));
// The shape an `evaluate: false` merge leaves: no check carries a task's id. (A command that is both a task's acceptance and a run check runs once, stamped run-level, but keeps the ids.)
const noTaskCheck = (r) => r.checks.length > 0 && r.checks.every((k) => k && !(Array.isArray(k.task_ids) && k.task_ids.length));

// -> the checks that failed on an earlier merge into the run's own branch and have not passed on any merge since, when the newest merge passed and ran no task check:
// [{ name, task }] ([] otherwise: a head that is red by its own checks, or green because the failed check ran again). `task` is the first task the failed check names, or null.
function unrerun(integrations, runId) {
  const own = `belay/integrate/${runId}`;
  const rows = (integrations || []).filter((i) => i && i.run_id === runId && i.into_branch === own && i.state === 'evaluated' && Array.isArray(i.checks)).sort((a, b) => began(a) - began(b));
  const newest = rows[rows.length - 1];
  if (!newest || newest.passed !== true || !noTaskCheck(newest)) return [];
  const out = new Map();
  rows.forEach((r, n) => {
    for (const c of r.checks) {
      if (!c || c.passed !== false || !Array.isArray(c.argv)) continue;
      const again = rows.slice(n + 1).some((o) => o.checks.some((k) => ranAgain(c, k)));
      if (!again && !out.has(keyOf(c))) out.set(keyOf(c), { name: label(c.argv), task: Array.isArray(c.task_ids) && c.task_ids.length ? c.task_ids[0] : null });
    }
  });
  return [...out.values()];
}

// The words for the done wake: what happened, never "passed" for the check that did not run.
const words = (list) => `halt lifted by hand, ${list.slice(0, 2).map((x) => x.name).join(', ')}${list.length > 2 ? ` and ${list.length - 2} more` : ''} not re-run`;

module.exports = { unrerun, words, ranAgain };
