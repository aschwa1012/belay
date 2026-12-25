'use strict';
// config-keys.cjs - the names in belay.config.json that a run does not read, at the top level and under `run`. A limit, or merge checks, put where belay would
// ignore them are refused before anything starts, since the run would go on without it; any other name is said in one line and the run starts.
// The `memory`, `agents`, `workers` and `prices` blocks refuse their own unknown names where they are parsed.

const C = require('./config.cjs');
const ML = require('../core/memory-levers.cjs');

const TOP = new Set([...C.KEY_NAMES.map((k) => k.split('.')[0]), 'memory', 'agents', 'workers', 'prices', 'pass_env', 'run']);
const RUN = new Set(['budget_usd', 'policy', 'merge_checks', 'landed_on']);
// The run's limits. Only `budget_usd` can be set in the config; the others belong to the run spec.
const LIMITS = new Set(['budget_usd', 'timeout_ms', 'max_fix_rounds', 'max_follow_ups', 'max_conflict_rounds', 'fix_hard_cap', 'max_parallel_builds', 'max_parallel_evaluations']);
const IN_SPEC = 'in the run spec (belay-spec.json)';

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isNumber = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

// Where a name belongs, or null when belay does not know it.
function placeOf(name, block, specKeys) {
  if (block === 'run' && TOP.has(name)) return 'at the top level';
  if (RUN.has(name)) return 'under "run"';
  if (Object.prototype.hasOwnProperty.call(ML.DEFAULTS, name)) return 'under "memory"';
  return specKeys.has(name) && name !== 'compact_at_tokens' ? IN_SPEC : null;
}

// Does this value ask for something the run would then go without: a limit, or checks to run on every merge? null, a timeout of 0 and an
// empty list ask for nothing.
function asks(name, value) {
  if (name === 'merge_checks') return value !== null && !(Array.isArray(value) && !value.length);
  return LIMITS.has(name) && isNumber(value) && !(name === 'timeout_ms' && Number(value) === 0);
}

// { error } for a limit or merge checks the run would go without, else { warning } (one line, or null). `spec` is the parsed run spec,
// `specKeys` the names it may hold. What the spec or `run` states as well is not lost, so it is only said.
function check(found, spec, specKeys, { interactive = false } = {}) {
  if (!found || !found.found || !isObject(found.config)) return { warning: null };
  const run = found.config.run;
  const said = [];
  for (const [block, names, known] of [[null, found.config, TOP], ['run', isObject(run) ? run : {}, RUN]]) {
    for (const [name, value] of Object.entries(names)) {
      if (known.has(name) || /^[$_/]/.test(name)) continue; // "$schema", "_note" and "//" are the usual ways to write a comment
      const shown = block ? `${block}.${name}` : name;
      const key = name === 'budget' ? 'budget_usd' : name;
      const stated = spec[key] !== undefined || (RUN.has(key) && isObject(run) && run[key] !== undefined);
      if (asks(key, value) && !stated) {
        const fix = key === 'timeout_ms' && interactive ? 'remove it, since an interactive run has no time limit (a headless run takes one in its run spec)'
          : `set it ${RUN.has(key) ? `as "${key}" under "run" in that file, or ${IN_SPEC}` : IN_SPEC}, or remove it`;
        return { error: `belay does not read "${shown}" there in ${found.path}, so the run would go without it: ${fix}` };
      }
      const place = placeOf(name, block, specKeys);
      said.push(`"${shown}" (${place ? `it belongs ${place}` : 'an unknown name'})`);
    }
  }
  if (run !== undefined && run !== null && !isObject(run)) said.push('"run" (it must be an object)');
  return { warning: said.length ? `${found.path} holds what belay does not read there, and it is ignored: ${said.join(', ')}` : null };
}

module.exports = { check };
