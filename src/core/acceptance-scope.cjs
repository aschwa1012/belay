'use strict';
// acceptance-scope.cjs — what a task made from another task (a fix, a follow-up, a merge-fix) takes as its acceptance when the run has merge checks.
//
// Such a task used to copy its parent's acceptance whole, so a broad suite re-ran for every round. With the run's merge checks set (run-merge-checks.cjs)
// the merged head is protected by them, so the copy drops each parent command a merge check covers (the same command, or a `node --test` run whose test
// files a merge check names, in the same directory: check-dedup.cjs coveredBy). The floor: `files_within_owned` and the other fields stay, and at least one
// command stays (the parent's narrowest), so the task is never left unproven. What was dropped is recorded on the acceptance as
// `covered_by_run_checks: [{ argv, cwd? }]`, so nothing disappears silently. With no merge checks, or an acceptance with no commands, nothing changes.

const CD = require('./check-dedup.cjs');
const RMC = require('./run-merge-checks.cjs');

const valid = (c) => c && Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every((a) => typeof a === 'string');

// Pure: -> the acceptance to give, `runChecks` the run's merge checks ([{ argv, cwd? }]).
function scope(acceptance, runChecks) {
  const cmds = acceptance && Array.isArray(acceptance.commands) ? acceptance.commands : [];
  if (!cmds.length || !runChecks.length || acceptance.verdict === true) return acceptance;
  const covered = cmds.map((c) => valid(c) && runChecks.some((r) => CD.coveredBy(c, r)));
  if (!covered.some(Boolean)) return acceptance;
  let keep = cmds.map((_c, i) => !covered[i]);
  if (!keep.some(Boolean)) { // the floor: the narrowest node --test command stays; with no such command, or equal ones, the first (nothing else ranks them)
    let best = 0;
    cmds.forEach((c, i) => { if (valid(c) && CD.breadth(c) < CD.breadth(cmds[best])) best = i; });
    keep = cmds.map((_c, i) => i === best);
  }
  const dropped = cmds.filter((_c, i) => !keep[i]).map((c) => ({ ...c })); // whole, so it can run again (integrate, evaluate-run-checks.cjs) if the run's checks stop covering it
  if (!dropped.length) return acceptance;
  const carried = Array.isArray(acceptance.covered_by_run_checks) ? acceptance.covered_by_run_checks : []; // what the parent's own parents dropped stays recorded: a task derived from a derived task loses nothing
  const seen = new Set(), all = [...carried, ...dropped].filter((c) => { const k = CD.keyOf(c.argv, c.cwd || '.'); if (seen.has(k)) return false; seen.add(k); return true; });
  return { ...acceptance, commands: cmds.filter((_c, i) => keep[i]), covered_by_run_checks: all };
}

// In the core: the run's merge checks from its row.
const inherit = (E, runId, acceptance) => scope(acceptance, RMC.of(E, runId));

// From the run process, which has the core client: a read that fails leaves the acceptance as it was (nothing is dropped on a guess).
async function inheritVia(core, acceptance) {
  try {
    const run = ((await core.run.get({})) || {}).run;
    let list = run && run.merge_checks != null ? (typeof run.merge_checks === 'string' ? JSON.parse(run.merge_checks) : run.merge_checks) : [];
    if (!Array.isArray(list)) list = [];
    return scope(acceptance, list);
  } catch { return acceptance; }
}

module.exports = { scope, inherit, inheritVia };
