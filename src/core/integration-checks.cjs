'use strict';
// integration-checks.cjs — the extra commands one integrate call runs on the merged head (`checks`), in an acceptance command's own
// shape {argv, cwd?, timeout_ms?}. They belong to this call alone: no task owns them, and a later call carries none forward.

const { err } = require('./errors.cjs');

const MAX_CHECKS = 20;

// -> the commands as given, or []; throws E_ARGS before anything is merged or written.
// `who` and `field` name the caller and the argument in the messages (run.attach states the run's merge checks with the same shape).
function checkShape(v, who = 'integration.merge', field = 'checks') {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_CHECKS) throw err('E_ARGS', `${who}: ${field} must be a list of at most ${MAX_CHECKS} commands, each {argv, cwd?, timeout_ms?}`, { field });
  v.forEach((c, i) => {
    const at = { field, index: i };
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw err('E_ARGS', `${who}: ${field}[${i}] must be an object {argv, cwd?, timeout_ms?}`, at);
    const extra = Object.keys(c).filter((k) => !['argv', 'cwd', 'timeout_ms'].includes(k));
    if (extra.length) throw err('E_ARGS', `${who}: ${field}[${i}] has no field ${extra.join(', ')}; it takes argv, cwd and timeout_ms`, at);
    if (!Array.isArray(c.argv) || !c.argv.length || c.argv.some((x) => typeof x !== 'string') || !c.argv[0]) throw err('E_ARGS', `${who}: ${field}[${i}].argv must be a non-empty array of strings`, at);
    if (c.cwd !== undefined && (typeof c.cwd !== 'string' || !c.cwd)) throw err('E_ARGS', `${who}: ${field}[${i}].cwd must be a non-empty string`, at);
    if (c.timeout_ms !== undefined && !(Number.isSafeInteger(c.timeout_ms) && c.timeout_ms > 0)) throw err('E_ARGS', `${who}: ${field}[${i}].timeout_ms must be a positive integer`, at);
  });
  return v;
}

// A check the call's shared budget ended, or never started, is `not_finished` with `passed: null`: it neither passed nor failed. A command that
// exceeded its OWN timeout is a failure (`passed: false`). The head's `passed` is false when any check really failed, null while any did not
// finish (the head is not checked), true only when every check passed.
const unfinishedOf = (checks) => (Array.isArray(checks) ? checks.filter((c) => c && c.not_finished === true) : []);
function headPassed(checks) {
  if (!checks.length) return null;
  if (checks.some((c) => c && c.passed === false)) return false;
  return checks.every((c) => c && c.passed === true) ? true : null;
}

module.exports = { checkShape, MAX_CHECKS, unfinishedOf, headPassed };
