'use strict';
// agent-defaults.cjs — the config file's `agents` block: a default model and effort per agent type, and for the
// orchestrator, and a worker type's tool list (ADR 0054 decision 4). Pure (it requires only tool-policy.cjs, which
// requires nothing), so `belay settings` can list it without loading the run manager.
//
// These are defaults only. A model or effort given explicitly (a worker_spawn argument, the run spec's `model`,
// `belay run --effort`) always wins, and an unset default falls back to the built-in roster below.
// Every resolution names where the value came from, so a receipt never shows a bare model.

const TP = require('./tool-policy.cjs'); // pure
const WS = require('./worker-surface.cjs'); // pure
const DT = require('./deny-tools.cjs'); // pure at load

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']; // ADR 0028 decision 1; launch.cjs re-exports
const WORKER_TYPES = ['coder', 'tester', 'reviewer', 'researcher'];
const AGENT_KEYS = [...WORKER_TYPES, 'orchestrator'];
const FIELDS = ['model', 'effort'];
// A worker type (not the orchestrator, which is always Claude Code) may also name the model its Codex workers use. It is a field apart from
// `model`, which is a Claude Code roster model: a Codex spawn never takes `model`, and a Claude Code spawn never takes `codex_model`.
const CODEX_FIELD = 'codex_model';
const CODEX_EFFORT_FIELD = 'codex_effort'; // a Codex worker's reasoning effort: a field apart from `effort`, which is a Claude Code level ('max' is valid there)
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
// ADR 0054 decision 4: a worker type's tool list (its ceiling and default). The orchestrator's list is fixed by decision 1.
const TOOLS_FIELD = 'tools';
const SURFACE_FIELD = 'worker_surface'; // pass | locked, for any type (worker-surface.cjs); the top-level key is the default for all
const DENY_FIELD = DT.FIELD; // deny_tools: the built-in tools a worker type leaves out in pass mode (deny-tools.cjs); the orchestrator keeps its own
const EXCLUDE_FIELD = 'exclude'; // what the user leaves out in pass mode, added to the top-level workers.exclude (exclusions.cjs)
const CONNECTORS_FIELD = 'connectors'; // the account connectors a pass-mode agent may have (connectors.cjs); a worker type's list replaces workers.connectors
const fieldsOf = (type) => (type === 'orchestrator' ? [...FIELDS, SURFACE_FIELD, EXCLUDE_FIELD, CONNECTORS_FIELD] : [...FIELDS, CODEX_FIELD, CODEX_EFFORT_FIELD, TOOLS_FIELD, DENY_FIELD, SURFACE_FIELD, EXCLUDE_FIELD, CONNECTORS_FIELD]);
const NOT_CLAUDE = /^(gpt|codex|o[0-9])/i; // a Codex model named under `model` would be passed to Claude Code coders
const ORCHESTRATOR_MODEL = 'claude-opus-5-6'; // ADR 0021 amendment 4; launch.cjs's DEFAULT_ORCHESTRATOR_MODEL.
const DEFAULT_EFFORT = 'medium'; // stated by belay for a coder, a tester, a Claude Code worker with no type and the headless orchestrator, whatever the model

// The production roster (ADR 0021): what a worker of each type gets when neither the spawn nor the config says. The orchestrator
// has no entry here: its built-in model is launch.cjs's and its effort depends on the kind of run (forOrchestrator).
const BUILTIN = Object.freeze({
  coder: Object.freeze({ model: 'claude-sonnet-5-6', effort: DEFAULT_EFFORT }),
  tester: Object.freeze({ model: 'claude-sonnet-5-6', effort: DEFAULT_EFFORT }),
  reviewer: Object.freeze({ model: 'claude-opus-5-6', effort: 'high' }),
  researcher: Object.freeze({ model: 'claude-opus-5-6', effort: 'high' }),
});

// Returns { value: { <type>: { model?, effort? } } } holding only the set fields, or { error }. A null field is
// "unset". Unknown types and fields are refused, never ignored: a typo would otherwise be a default that never applies.
function parseAgentsBlock(block) {
  if (block === undefined || block === null) return { value: {} };
  if (typeof block !== 'object' || Array.isArray(block)) return { error: 'agents must be an object' };
  const value = {};
  for (const [type, fields] of Object.entries(block)) {
    if (!AGENT_KEYS.includes(type)) return { error: `agents.${type} is not an agent type (known: ${AGENT_KEYS.join(', ')})` };
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { error: `agents.${type} must be an object` };
    for (const [f, v] of Object.entries(fields)) {
      if (!fieldsOf(type).includes(f)) return { error: `agents.${type}.${f} is not a setting (known: ${fieldsOf(type).join(', ')})` };
      if (v === null) continue;
      if (f === TOOLS_FIELD) {
        const c = TP.checkList(v, `agents.${type}.tools`);
        if (c.error) return { error: c.error };
        (value[type] = value[type] || {})[f] = c.value;
        continue;
      }
      if (f === DENY_FIELD) {
        const c = DT.checkList(v, `agents.${type}.${f}`);
        if (c.error) return { error: c.error };
        (value[type] = value[type] || {})[f] = c.value;
        continue;
      }
      if (f === EXCLUDE_FIELD) {
        const c = require('./exclusions.cjs').parse(v, `agents.${type}.exclude`);
        if (c.error) return { error: c.error };
        (value[type] = value[type] || {})[f] = c.value;
        continue;
      }
      if (f === CONNECTORS_FIELD) {
        const c = require('./connectors.cjs').parse(v, `agents.${type}.connectors`);
        if (c.error) return { error: c.error };
        (value[type] = value[type] || {})[f] = c.value; // [] is kept: a type with no connectors replaces the top-level list
        continue;
      }
      if (f === SURFACE_FIELD) {
        if (!WS.check(v)) return { error: `agents.${type}.${f} must be one of ${WS.MODES.join(', ')} or null` };
        (value[type] = value[type] || {})[f] = v;
        continue;
      }
      if ((f === 'model' || f === CODEX_FIELD) && !(typeof v === 'string' && v.length > 0)) return { error: `agents.${type}.${f} must be a non-empty string or null` };
      if (f === 'model' && NOT_CLAUDE.test(v)) return { error: `agents.${type}.model ${JSON.stringify(v)} is not a Claude model: Claude Code workers would be launched with it; a Codex model goes in agents.${type}.${CODEX_FIELD}` };
      if (f === CODEX_EFFORT_FIELD && !CODEX_EFFORTS.includes(v)) return { error: `agents.${type}.${f} must be one of ${CODEX_EFFORTS.join(', ')} or null` };
      if (f === 'effort' && !EFFORT_LEVELS.includes(v)) return { error: `agents.${type}.effort must be one of ${EFFORT_LEVELS.join(', ')} or null` };
      (value[type] = value[type] || {})[f] = v;
    }
  }
  return { value };
}

// From a discovered config (config.cjs `discover`): { types, path } or { error } naming the file.
function fromConfig(found) {
  const block = found && found.found && found.config ? found.config.agents : undefined;
  const parsed = parseAgentsBlock(block);
  if (parsed.error) return { error: `${found.path}: ${parsed.error}` };
  const top = found && found.found && found.config ? found.config.worker_surface : undefined; // the default for every type
  if (top !== undefined && !WS.check(top)) return { error: `${found.path}: worker_surface must be one of ${WS.MODES.join(', ')}` };
  const allow = workersAllowSubagents(found && found.found && found.config ? found.config.workers : undefined);
  if (allow.error) return { error: `${found.path}: ${allow.error}` };
  const workers = found && found.found && found.config ? found.config.workers : undefined;
  const ex = require('./exclusions.cjs').fromWorkers(workers);
  if (ex.error) return { error: `${found.path}: ${ex.error}` };
  const anyExclude = ex.value && Object.values(ex.value).some((l) => l.length);
  const cn = require('./connectors.cjs').fromWorkers(workers);
  if (cn.error) return { error: `${found.path}: ${cn.error}` };
  return { types: parsed.value, path: found && found.found ? found.path : null, surface: top === undefined ? null : top, ...(allow.value ? { allowSubagents: true } : {}), ...(anyExclude ? { exclude: ex.value } : {}), ...(cn.value.length ? { connectors: cn.value } : {}) };
}

// The config's `workers` block: `allow_subagents` (true lifts the denied list of a pass-mode worker and the guard against a worker's shell
// starting its own session) and `exclude` (exclusions.cjs reads that one). Returns { value } or { error }.
function workersAllowSubagents(block) {
  if (block === undefined || block === null) return { value: false };
  if (typeof block !== 'object' || Array.isArray(block)) return { error: 'workers must be an object' };
  const bad = Object.keys(block).find((k) => k !== 'allow_subagents' && k !== 'exclude' && k !== 'connectors');
  if (bad) return { error: `workers.${bad} is not a setting (known: allow_subagents, exclude, connectors)` };
  if (block.allow_subagents !== undefined && typeof block.allow_subagents !== 'boolean') return { error: 'workers.allow_subagents must be true or false' };
  return { value: block.allow_subagents === true };
}

// One value and its source: the explicit one if given (an empty string is not given), else the configured default,
// else the type's built-in default, else null from 'default'.
function pick(defaults, type, field, explicit, explicitLabel) {
  if (explicit !== undefined && explicit !== null && explicit !== '') return { value: explicit, source: explicitLabel };
  const set = defaults && defaults.types && defaults.types[type] && defaults.types[type][field];
  if (set !== undefined && set !== null) return { value: set, source: `${defaults.path} agents.${type}.${field}` };
  const built = BUILTIN[type] && BUILTIN[type][field];
  if (built !== undefined) return { value: built, source: `built-in default for ${type}` };
  return { value: null, source: 'default' };
}

// The model and effort a worker spawn uses. The configured `model` and `effort` are Claude's, so neither is applied to a Codex spawn; a
// Codex spawn takes the type's `codex_model` and `codex_effort` when the config sets them (no built-in: without them the launch passes
// neither and the user's Codex config decides). An explicit model or effort is left for validation as before.
function forWorker(defaults, { agent_type, model, effort, substrate }) {
  const none = { value: null, source: 'default' };
  const given = !(model === undefined || model === null || model === '');
  const codexSet = defaults && defaults.types && defaults.types[agent_type] && defaults.types[agent_type][CODEX_FIELD];
  const m = substrate !== 'codex' ? pick(defaults, agent_type, 'model', model, 'spawn argument')
    : given ? { value: model, source: 'spawn argument' }
    : codexSet ? { value: codexSet, source: `${defaults.path} agents.${agent_type}.${CODEX_FIELD}` } : none;
  const effortGiven = !(effort === undefined || effort === null || effort === '');
  const codexEffortSet = defaults && defaults.types && defaults.types[agent_type] && defaults.types[agent_type][CODEX_EFFORT_FIELD];
  const e = substrate !== 'codex' ? pick(defaults, agent_type, 'effort', effort, 'spawn argument') // a Claude field never applies to Codex, nor a Claude built-in
    : effortGiven ? { value: effort, source: 'spawn argument' }
    : codexEffortSet ? { value: codexEffortSet, source: `${defaults.path} agents.${agent_type}.${CODEX_EFFORT_FIELD}` } : none;
  return { agent_type, model: m, effort: e };
}

// The orchestrator's model and effort: the run spec's `model` and `belay run --effort` win, then the config's
// agents.orchestrator, then `builtinModel` and DEFAULT_EFFORT. An `interactive` orchestrator is the user's own session: with no
// effort given it gets none, and the user's own level counts.
function forOrchestrator(defaults, { model, effort, builtinModel, interactive = false }) {
  const m = pick(defaults, 'orchestrator', 'model', model, 'run spec model');
  if (m.value === null) { m.value = builtinModel; }
  const e = pick(defaults, 'orchestrator', 'effort', effort, '--effort');
  return { model: m, effort: e.value === null && !interactive ? { value: DEFAULT_EFFORT, source: 'built-in default for orchestrator' } : e };
}

// Written beside the adapter's mcp.json only when the config sets a worker type's default or a top-level worker_surface, so a run
// without any has the argv and files it always had. `surface` is in the file only when set. Returns the file's path, or null.
function writeFile(dir, defaults) {
  if (!defaults || !(Object.keys(defaults.types).some((t) => t !== 'orchestrator') || defaults.surface || defaults.allowSubagents || defaults.exclude || defaults.connectors)) return null;
  const file = `${String(dir).split('\\').join('/')}/agent-defaults.json`;
  require('node:fs').writeFileSync(file, `${JSON.stringify({ path: defaults.path, types: defaults.types, ...(defaults.surface ? { surface: defaults.surface } : {}), ...(defaults.allowSubagents ? { allow_subagents: true } : {}), ...(defaults.exclude ? { exclude: defaults.exclude } : {}), ...(defaults.connectors ? { connectors: defaults.connectors } : {}) }, null, 2)}\n`);
  return file;
}

// The line `belay run` says at its start when the config limits a type with `agents.<type>.tools` and that type launches in pass mode, which
// does not read the list; null when no limit is lost. Only `locked` gives the list back: `deny_tools` leaves out the tools it names and no others.
function lostLimitsLine(defaults) {
  const lost = WORKER_TYPES.filter((t) => defaults && defaults.types && defaults.types[t] && defaults.types[t][TOOLS_FIELD] && WS.forType(defaults, t) === 'pass');
  if (!lost.length) return null;
  return `belay run: your tool limits do not apply to these Claude Code workers: ${lost.map((t) => `${t} (agents.${t}.tools)`).join(', ')}. They run on your own Claude Code setup, with its built-in tools. To get a limit back: ${lost.map((t) => `belay settings agents.${t}.worker_surface locked`).join('; ')}. To keep your setup and leave out single tools, name them in agents.<type>.deny_tools.`;
}

module.exports = { lostLimitsLine, DENY_FIELD, EXCLUDE_FIELD, CONNECTORS_FIELD, SURFACE_FIELD, CODEX_FIELD, CODEX_EFFORT_FIELD, CODEX_EFFORTS, TOOLS_FIELD, fieldsOf, NOT_CLAUDE, ORCHESTRATOR_MODEL, DEFAULT_EFFORT, BUILTIN, forOrchestrator, writeFile, EFFORT_LEVELS, WORKER_TYPES, AGENT_KEYS, FIELDS, parseAgentsBlock, fromConfig, pick, forWorker };
