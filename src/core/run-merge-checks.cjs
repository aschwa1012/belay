'use strict';
// run-merge-checks.cjs — the run's merge checks: commands the run's spec (or the project's belay.config.json `run.merge_checks`) names once, which
// every integration the run makes must pass on the merged head, beside the merged tasks' own acceptance commands and the call's own `checks`.
// Stored on the run row as JSON text (`merge_checks`); null reads as none, so a run that states none behaves as it always did.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');
const { checkShape } = require('./integration-checks.cjs');

// run.attach: null or a list of {argv, cwd?, timeout_ms?}. -> the JSON text to store, or null.
function forAttach(v, who = 'run.attach') {
  if (v === null || v === undefined) return null;
  const list = checkShape(v, who, 'merge_checks');
  if (!list.length) return null;
  return JSON.stringify(list.map((c) => ({ argv: c.argv, ...(c.cwd !== undefined ? { cwd: c.cwd } : {}), ...(c.timeout_ms !== undefined ? { timeout_ms: c.timeout_ms } : {}) })));
}

// The run's merge checks as the integration runs them: each marked `run_level`, so its row says which commands were the run's.
// A stored value that does not read as a valid list is an error, never a silent "none": the checks the run asked for would not run.
function of(E, runId) {
  const run = runId ? rows.current(E.store, 'run', runId) : null;
  if (!run || run.merge_checks == null) return [];
  let list;
  try { list = typeof run.merge_checks === 'string' ? JSON.parse(run.merge_checks) : run.merge_checks; } catch { list = null; }
  if (!Array.isArray(list)) throw err('E_INTERNAL', `the run's merge_checks cannot be read; nothing was merged (run ${runId})`, { run_id: runId });
  return list.map((c) => ({ ...c, run_level: true }));
}

// run.setMergeChecks { merge_checks } — the orchestrator's (or the launching process's) write: replaces the run's merge checks, [] or null clears them.
// -> { run_id, merge_checks: [command] (what is now stored), replaced: [command] (what it replaced) }. Refused before anything is written when the
// shape is wrong or the run has ended or has no row. The answer is read back from the row it wrote, never from the argument.
async function set(E, caller, args) {
  if (!args || args.merge_checks === undefined) throw err('E_ARGS', 'run.setMergeChecks needs merge_checks: a list of commands, or [] to clear', { field: 'merge_checks' });
  const text = forAttach(args.merge_checks, 'run.setMergeChecks');
  const prev = rows.current(E.store, 'run', caller.run_id);
  if (!prev) throw err('E_NOT_FOUND', `no run row exists for ${caller.run_id}`, { run_id: caller.run_id });
  if (prev.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended`, { run_id: caller.run_id, ended_at: prev.ended_at });
  const { appendRunRow } = require('./methods-run.cjs');
  const row = appendRunRow(E, { ...prev, merge_checks: text }, E.writtenBy(caller));
  E.noteWrite();
  const stored = (r) => { try { return r && r.merge_checks != null ? (typeof r.merge_checks === 'string' ? JSON.parse(r.merge_checks) : r.merge_checks) : []; } catch { return []; } };
  return { run_id: caller.run_id, merge_checks: stored(row), replaced: stored(prev) };
}

module.exports = { forAttach, of, set };
