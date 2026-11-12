'use strict';
// hard-cap.cjs — which fix hard cap a run row states, and which one nobody set. The run row keeps the effective value and where it came
// from (`fix_hard_cap`, `fix_hard_cap_source`). A cap the user declared (the run spec's `fix_hard_cap` key, the only place it is read; source `run spec`) is a
// refusal: task.create throws E_FIX_ROUNDS past it. The DEFAULT cap (5, set when the run has no timeout and nobody stated one) refuses
// nothing: past it the fix is made and the fact is shown (the create answer's `cap_notice`, the work task's `fix_past_default_cap` (counted from its fix rows, review or not), the notices
// and the done summary). Every reader goes through this file, so a row written by an older build reads the same way.

const DEFAULT_SOURCE = 'default, no run timeout';
const DEFAULT_FIX_HARD_CAP = 5;

const num = (run) => (run && run.fix_hard_cap != null ? Number(run.fix_hard_cap) : null);
const isDefault = (run) => num(run) != null && run.fix_hard_cap_source === DEFAULT_SOURCE;

// The cap the user declared, or null (none, or only the default).
const declared = (run) => (num(run) != null && !isDefault(run) ? num(run) : null);
// The default cap in force and unset by anyone, or null.
const defaulted = (run) => (isDefault(run) ? num(run) : null);

// The fact for the fix being made now when `used` fix tasks already exist for the work (null while within the default).
function noticeFor(run, root, used) {
  const d = defaulted(run);
  if (d == null || used < d) return null;
  return `this is fix ${used + 1} for ${root}, past belay's default of ${d}; no cap was set for this run`;
}

module.exports = { DEFAULT_SOURCE, DEFAULT_FIX_HARD_CAP, declared, defaulted, isDefault, noticeFor };
