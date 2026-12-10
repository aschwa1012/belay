'use strict';
// landed-on.cjs — the `landed_on` setting: a ref the user keeps current (for example "origin/main") that work counts as landed on
// when it went in another way than belay's own merge, such as a squash pull request. The run spec's key over `run.landed_on` in
// belay.config.json over nothing. belay never fetches the ref. Returns { value } (null when unset) or { error }.

function check(v, where) {
  if (typeof v !== 'string' || !v.trim() || v.startsWith('-')) return { error: `${where} must be a ref such as "origin/main" (not empty, not beginning with a dash)` };
  return { value: v.trim() };
}

// `found` is config.cjs's discover result; `spec` the run spec or an empty object.
function resolve(spec, found) {
  if (spec && spec.landed_on !== undefined && spec.landed_on !== null) return check(spec.landed_on, 'landed_on');
  const run = found && found.found && found.config ? found.config.run : null;
  if (run && typeof run === 'object' && run.landed_on !== undefined && run.landed_on !== null) return check(run.landed_on, `run.landed_on in ${found.path}`);
  return { value: null };
}

module.exports = { resolve, check };
