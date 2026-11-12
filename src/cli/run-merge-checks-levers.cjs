'use strict';
// run-merge-checks-levers.cjs — the run's merge checks: commands every integration of the run must pass on the merged head, beside the merged
// tasks' own acceptance (src/core/run-merge-checks.cjs). `merge_checks` in the run spec, else `run.merge_checks` in belay.config.json; a spec
// `null` or `[]` turns a config's list off for the run. Each command is {argv, cwd?, timeout_ms?}, checked with the shape `integrate` takes
// for its own `checks`, so a bad list is refused at launch, before any process starts. Unset: nothing is added, as before.

const { checkShape } = require('../core/integration-checks.cjs');
const CD = require('../core/check-dedup.cjs');

// Adds merge_checks / merge_checks_source to `out` when a list applies. Returns { error } or {}.
function applyMergeChecks(out, spec, opts = {}) {
  const cfg = opts.config && opts.config.run && opts.config.run.merge_checks;
  let list = null, source = null;
  try {
    if (spec.merge_checks !== undefined) { list = spec.merge_checks === null ? [] : checkShape(spec.merge_checks, 'spec', 'merge_checks'); source = 'spec'; } else if (cfg !== undefined && cfg !== null) {
      list = checkShape(cfg, opts.config.path, 'run.merge_checks'); source = opts.config.path;
    }
  } catch (e) { return { error: e.message }; }
  if (spec.merge_checks_locked !== undefined) {
    if (typeof spec.merge_checks_locked !== 'boolean') return { error: 'merge_checks_locked must be true or false' };
    if (spec.merge_checks_locked && !list) return { error: 'merge_checks_locked needs merge_checks in the spec or run.merge_checks in the config: there is nothing to lock (use [] to lock an empty list)' };
    if (spec.merge_checks_locked) out.merge_checks_locked = true;
  }
  if (list) { out.merge_checks = list; out.merge_checks_source = source; } // [] is stated too: at a relaunch it clears what the run holds; unstated, the run's stored list stays
  return {};
}

// The sentence the orchestrator's run line carries when the run has merge checks; '' otherwise (the prompt is then as it was).
const SHOWN = 6;
function mergeChecksLine(levers) {
  const l = levers && Array.isArray(levers.merge_checks) ? levers.merge_checks : [];
  const locked = !!(levers && levers.merge_checks_locked);
  if (!l.length) return locked ? ' The operator locked this run\'s merge checks as none: `merge_checks` on `task_create` is refused.' : '';
  const names = CD.labels(l).slice(0, SHOWN).map((s) => `\`${s}\``).join('; ') + (l.length > SHOWN ? `; and ${l.length - SHOWN} more` : '');
  const from = levers.merge_checks_source ? ` (from ${levers.merge_checks_source === 'spec' ? 'the spec' : require('node:path').basename(String(levers.merge_checks_source))})` : '';
  return ` This run has merge checks${from}: belay runs ${names} on the merged head at every integrate, beside each task's own acceptance, so a task's acceptance need not repeat them. ${locked ? 'The operator locked them: `merge_checks` on `task_create` is refused' : 'You can replace them with \`merge_checks\` on \`task_create\`'}${locked ? '' : levers.merge_checks_source && levers.merge_checks_source !== 'spec' ? '; a list in the config file is stated again at every relaunch of the run, and replaces what you set' : ''}.`;
}

module.exports = { applyMergeChecks, mergeChecksLine };
