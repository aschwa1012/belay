'use strict';
// memory-levers.cjs (core) — ADR 0041 decision 1: the pure spec of a run's memory levers. `parseMemoryBlock`
// validates the spec's optional `memory` block and `isDefault` says whether a block differs from the defaults.
// It requires only pure data, so run.attach can validate a block without loading the run manager; src/run reads the
// parsed block back with `leversFor`. Every lever that does anything new defaults off, except `notes`, which defaults on.

const { DEFAULT_MODE, MODES, ALLOWED: MODE_VALUES, normalize: normalizeMode, describe: describeModes } = require('./embedder-mode.cjs');

const DEFAULTS = Object.freeze({
  // ADR 0034 amendment 1: what the run does when the embedder fails: required (pause loudly, the default), keyword or off.
  on_embedder_failure: DEFAULT_MODE,
  redact: true,
  alpha: 0.5,
  project: null,
  cost_ledger: false,
  first_message_index: false, // the lever as a block states it; an unstated one follows `notes` (parseMemoryBlock), so the index is on with notes and off without
  index_bytes: 1600,
  index_min_relevance: 0.45, // provisional (research 2026-11-09, nano cosine): the floor of the SEARCH-LINE leg: a note is listed when its best cosine to the task's memory_queries lines is at least this and within 0.05 of the best such note. 0 turns the whole bar off (rank order up to the cap)
  index_min_relevance_spec: 0.6, // provisional: the floor of the SPEC leg when the task has search lines: a note whose cosine to the whole task spec is at least this is listed whatever the lines say. 0 turns that leg's bar off
  index_spec_only_floor: 0.55, // provisional: the floor when the task has NO search lines: the cosine to the whole task spec. 0 turns that bar off
  index_max_notes: 5, // the most notes the first-message index lists, inside index_bytes
  // ADR 0047: notes workers mean to share. Every behaviour below sits behind `notes`.
  notes: false, // the lever as a block states it; an unstated `notes` resolves ON when the block has a project and keeps redaction (resolveNotes), so a run with no memory.project behaves as before. This is the one default: the run side re-exports it
  notes_match_threshold: 0.8, // operator 2026-10-15 from the planted-duplicate study (offline/duplicates): valid only for the embedder it was measured on (voyage-4-nano q4, 1024); re-measure if the embedder changes
  notes_match_n: 3, // provisional: at most this many matches are returned for a pending note
  // The scrubber's write side (the lifecycle): off refuses, propose writes proposals and applies nothing, apply writes holds.
  scrub_action: 'propose',
  scrub_max_items: 40, // entries in one scrub hand-back
  scrub_alarm_holds: 20, // more holds than this from one scrub raise the alarm field (the call still succeeds)
  // The run-close stages (the Haiku scrubber and the Opus archive reviewer). Caps are real: the recorded cost is the binding check.
  scrub_wall_s: 300, // the scrubber's wall cap in seconds
  scrub_cost_cap_usd: 0.1, // the scrubber's cost cap in dollars: passed to the substrate as its budget; a scrub that recorded more applies nothing and its items are owed
  scrub_model: 'claude-haiku-5-5', // the scrubber's model: a Claude 5.5 or 5.6 id
  archive_review_auto: false, // the Opus archive reviewer runs at run close only when this is true; otherwise only `belay memory review` (or the panel button) dispatches it
  review_min_held: 3, // the archive reviewer runs at run close when the held queue has at least this many marks
  review_max_age_runs: 3, // ... or the oldest mark has waited this many runs
  review_wall_s: 600, // the reviewer's wall cap in seconds
  review_cost_cap_usd: 2, // the reviewer's cost cap in dollars (the whole queue is one spawn; leftovers carry over)
  archive_review_model: 'claude-opus-5-6', // the reviewer's model: a Claude 5.5 or 5.6 id
  search_log: false, // the search log: it keeps each search's query text in the store, so it is off for users; belay's own eval and pilot configs turn it on
  search_log_cap_mb: 500, // the search log's size cap; the oldest runs are pruned first
  // ADR 0047 amendment (2026-10-22): a note reported wrong is withheld from workers until it is reviewed; a run that disputes too many stops withholding.
  held_visibility: 'withhold', // withhold | warn: warn shows a held note to a worker with its warning line, as before
  held_breaker_count: 5, // the most notes one run's reports may withhold (bounded further by held_breaker_share)
  held_breaker_share: 0.2, // ... or this share of the project's live notes, whichever is fewer
  notes_sink: 'off', // off | record | penalty: record writes a note_chance fact per delivered note at task end; penalty records the same, its rank shift is not built yet
});

const BOOLEAN_KEYS = ['redact', 'cost_ledger', 'first_message_index', 'notes', 'archive_review_auto'];
const MODEL_RE = /^claude-(?:haiku-5-5|(?:sonnet|opus)-5-[56])$/; // a Claude 5.5 or 5.6 model id (Haiku has no 5.6): the only models the roster allows (ADR 0021 amendments 5 and 6)
const SCRUB_ACTIONS = ['off', 'propose', 'apply'];
const SINKS = ['off', 'record', 'penalty'];
const HELD_VIS = ['withhold', 'warn'];
const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const INDEX_BYTES_MAX = 4096; // ADR 0042 decision 2

// `notes` resolves on by default but notes live in the project namespace, so a run that did not say `notes` has them only when it
// has a project and keeps redaction on. `belay init` and `belay run` supply the project when none is set (ADR 0041 amendment, ADR 0088);
// this file only reads the block it is given. An explicit `notes` is taken as given, and refused below when it cannot work.
function resolveNotes(v, given) {
  if (given) return v.notes;
  return v.project !== null && v.redact !== false;
}

// The levers of a run that gave no memory block: every default (notes off here, there being no project in the block; `belay run` fills one in).
function defaultLevers() { return { ...DEFAULTS }; }

function boundedInt(v, max) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;
}

// Keys that once were levers and nothing sets any more. An eval-only key is REFUSED (a spec or config naming it is a mistake that would
// silently run without what it asked for); every other removed key is IGNORED, with a warning that names it, so an older spec or
// config keeps working. A stored run row is read with `stored: true`: both kinds are dropped, never refused, and never warned.
const REFUSED_KEYS = Object.freeze(['native_memory', 'handback_question']);
// The six levers of the memory that came before notes (per-turn rows, mechanical summaries, wrap-ups, the move of a worker's rows into the project).
const OLD_MEMORY_KEYS = Object.freeze(['capture', 'observations', 'summaries', 'wrapup', 'project_writes', 'turn_rows']);
// The eleven levers that chose a search setup (0.3.2 to 0.7.0). Whatever their value, they are ignored, and one line names all of them.
const SEARCH_KEYS = Object.freeze(['profile', 'profile_cpu', 'embedder', 'reranker', 'routing', 'routing_cpu', 'rerank_depth', 'rerank_bound_ms', 'on_heavy_failure', 'on_heavy_behind', 'vram_headroom_gb']);
const IGNORED_KEYS = Object.freeze(['rules', 'notes_reflection', 'notes_lesson_question', 'notes_overflow_line', 'notes_trust_wording', 'note_review', 'note_review_model', 'note_review_cost_cap_usd', 'knowledge_agent', 'bottle', 'bottle_bytes', ...OLD_MEMORY_KEYS, ...SEARCH_KEYS]);
// A removed lever that did something when it was on: an off value is ignored like any removed key, an on value is refused (not stored rows).
const REFUSED_WHEN_ON_KEYS = Object.freeze(['knowledge_agent', 'bottle', ...OLD_MEMORY_KEYS]);
const offValue = (k) => (k === 'summaries' ? 'off' : false); // what a removed lever said when it was off
const refusedMessage = (k, prefix = 'memory.') => `${prefix}${k} was removed (it was an eval-only key nothing sets): delete the key`;
// The removed search levers of `keys` as one sentence: what is used instead is the same for each.
function searchIgnoredMessage(keys, prefix = 'memory.') {
  const names = keys.map((k) => `${prefix}${k}`), many = names.length > 1;
  return `${many ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} were removed and are ignored` : `${names[0]} was removed and is ignored`}: notes are searched one way, by one small model on the processor joined with keyword search. Delete ${many ? 'them' : 'it'}`;
}
const ignoredMessage = (k, prefix = 'memory.') => (SEARCH_KEYS.includes(k) ? searchIgnoredMessage([k], prefix) : `${prefix}${k} was removed and is ignored: delete the key`);
// The sentences for several ignored keys: one each, and one for all the search levers together.
function ignoredMessages(keys) {
  const search = keys.filter((k) => SEARCH_KEYS.includes(k));
  return [...keys.filter((k) => !SEARCH_KEYS.includes(k)).map((k) => ignoredMessage(k)), ...(search.length ? [searchIgnoredMessage(search)] : [])];
}
const refusedOnMessage = (k, prefix = 'memory.') => `${prefix}${k} was removed and cannot be turned on${OLD_MEMORY_KEYS.includes(k) ? '; notes replace it' : ''}: delete the key`;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Returns { value } (every key present, defaults filled) or { error } naming the key. `undefined` and null
// both mean "no block". Unknown keys, wrong types and a lever whose prerequisite is off are refused. A removed key (above) is refused or
// dropped; `ignored` names the dropped ones, present only when there are some.
// `opts.stored`: the block is a stored run row's, so every removed key is dropped, whatever its value.
function parseMemoryBlock(block, opts = {}) {
  if (block === undefined || block === null) return { value: defaultLevers() };
  if (typeof block !== 'object' || Array.isArray(block)) return { error: 'memory must be an object' };
  let ignored = [];
  if ([...REFUSED_KEYS, ...IGNORED_KEYS].some((k) => has(block, k))) {
    const bad = REFUSED_KEYS.find((k) => has(block, k));
    if (bad && !opts.stored) return { error: refusedMessage(bad) };
    const on = REFUSED_WHEN_ON_KEYS.find((k) => has(block, k) && block[k] !== offValue(k));
    if (on && !opts.stored) return { error: refusedOnMessage(on) };
    ignored = IGNORED_KEYS.filter((k) => has(block, k));
    const copy = { ...block };
    for (const k of [...REFUSED_KEYS, ...IGNORED_KEYS]) delete copy[k];
    block = copy;
  }
  for (const key of Object.keys(block)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
      return { error: `memory.${key} is not a known memory lever (known: ${Object.keys(DEFAULTS).join(', ')})` };
    }
  }
  const v = { ...DEFAULTS, ...block };
  v.notes = resolveNotes(v, Object.prototype.hasOwnProperty.call(block, 'notes'));
  if (!Object.prototype.hasOwnProperty.call(block, 'first_message_index')) v.first_message_index = v.notes; // the index follows notes unless the block says
  const mode = normalizeMode(v.on_embedder_failure);
  if (mode === null) return { error: `memory.on_embedder_failure must be one of ${describeModes()}` };
  v.on_embedder_failure = mode;
  for (const k of BOOLEAN_KEYS) {
    if (typeof v[k] !== 'boolean') return { error: `memory.${k} must be true or false` };
  }
  if (typeof v.alpha !== 'number' || !Number.isFinite(v.alpha) || v.alpha < 0 || v.alpha > 1) {
    return { error: 'memory.alpha must be a number from 0 to 1' };
  }
  if (v.project !== null && !(typeof v.project === 'string' && PROJECT_RE.test(v.project))) {
    return { error: 'memory.project must be null or match ^[a-z0-9][a-z0-9._-]{0,63}$' };
  }
  if (!boundedInt(v.index_bytes, INDEX_BYTES_MAX)) return { error: `memory.index_bytes must be an integer from 1 to ${INDEX_BYTES_MAX}` };
  if (typeof v.index_min_relevance !== 'number' || !(v.index_min_relevance >= 0 && v.index_min_relevance <= 1)) return { error: 'memory.index_min_relevance must be a number from 0 to 1' };
  for (const k of ['index_min_relevance_spec', 'index_spec_only_floor']) if (typeof v[k] !== 'number' || !(v[k] >= 0 && v[k] <= 1)) return { error: `memory.${k} must be a number from 0 to 1` };
  if (!boundedInt(v.index_max_notes, 20)) return { error: 'memory.index_max_notes must be an integer from 1 to 20' };
  if (typeof v.notes_match_threshold !== 'number' || !(v.notes_match_threshold > 0 && v.notes_match_threshold <= 1)) return { error: 'memory.notes_match_threshold must be a number above 0 and at most 1' };
  if (!SCRUB_ACTIONS.includes(v.scrub_action)) return { error: `memory.scrub_action must be one of ${SCRUB_ACTIONS.join(', ')}` };
  if (!boundedInt(v.scrub_max_items, 500)) return { error: 'memory.scrub_max_items must be an integer from 1 to 500' };
  if (!boundedInt(v.scrub_alarm_holds, 500)) return { error: 'memory.scrub_alarm_holds must be an integer from 1 to 500' };
  if (!boundedInt(v.notes_match_n, 10)) return { error: 'memory.notes_match_n must be an integer from 1 to 10' };
  if (v.notes && v.project === null) return { error: 'memory.notes needs memory.project: notes live in the project namespace' };
  // Notes outlive the run in the project namespace, so they never take unredacted text.
  if (v.notes && v.redact === false) return { error: 'memory.redact false cannot be combined with memory.notes true: the project namespace outlives the run and must never hold unredacted text' };
  if (v.archive_review_auto && !v.notes) return { error: 'memory.archive_review_auto needs memory.notes' };
  for (const [k, max] of [['scrub_wall_s', 3600], ['review_wall_s', 7200], ['review_min_held', 500], ['review_max_age_runs', 1000]]) if (!boundedInt(v[k], max)) return { error: `memory.${k} must be an integer from 1 to ${max}` };
  for (const [k, max] of [['scrub_cost_cap_usd', 5], ['review_cost_cap_usd', 20]]) if (typeof v[k] !== 'number' || !(v[k] > 0 && v[k] <= max)) return { error: `memory.${k} must be a number above 0 and at most ${max}` };
  for (const k of ['scrub_model', 'archive_review_model']) if (typeof v[k] !== 'string' || !MODEL_RE.test(v[k])) return { error: `memory.${k} must be a Claude 5.5 or 5.6 model id (claude-haiku-5-5, claude-sonnet-5-5, claude-sonnet-5-6, claude-opus-5-5 or claude-opus-5-6)` };
  if (!HELD_VIS.includes(v.held_visibility)) return { error: `memory.held_visibility must be one of ${HELD_VIS.join(', ')}` };
  if (!boundedInt(v.held_breaker_count, 500)) return { error: 'memory.held_breaker_count must be an integer from 1 to 500' };
  if (typeof v.held_breaker_share !== 'number' || !(v.held_breaker_share > 0 && v.held_breaker_share <= 1)) return { error: 'memory.held_breaker_share must be a number above 0 and at most 1' };
  if (!SINKS.includes(v.notes_sink)) return { error: `memory.notes_sink must be one of ${SINKS.join(', ')}` };
  if (v.notes_sink !== 'off' && !v.notes) return { error: 'memory.notes_sink needs memory.notes' };
  if (typeof v.search_log !== 'boolean') return { error: 'memory.search_log must be true or false' };
  if (!boundedInt(v.search_log_cap_mb, 1048576)) return { error: 'memory.search_log_cap_mb must be an integer from 1 to 1048576' };
  return ignored.length && !opts.stored ? { value: v, ignored } : { value: v };
}

function isDefault(levers) {
  if (!levers) return true;
  const d = defaultLevers();
  return Object.keys(DEFAULTS).every((k) => levers[k] === d[k]);
}

// What each lever is, for a command that lists and sets them (`belay settings`). Every key of DEFAULTS has an
// entry: the type comes from the default's own type unless OVERRIDES names a tighter one, so a lever added to
// DEFAULTS is listed and settable with no edit here. parseMemoryBlock stays the one judge of a value: a caller
// that parses a value by its type here still asks parseMemoryBlock before it writes.
// TYPES[key] = { type: 'boolean'|'number'|'integer'|'enum'|'string', values?, min?, max?, minExclusive?, nullable? }; `values` only for enums.
const OVERRIDES = {
  // the aliases stop (required) and continue (keyword) are handled by the parser, not listed in values
  on_embedder_failure: { type: 'enum', values: MODES },
  alpha: { type: 'number', min: 0, max: 1 },
  project: { type: 'string', nullable: true },
  index_bytes: { type: 'integer', min: 1, max: INDEX_BYTES_MAX },
  index_min_relevance: { type: 'number', min: 0, max: 1 },
  index_min_relevance_spec: { type: 'number', min: 0, max: 1 },
  index_spec_only_floor: { type: 'number', min: 0, max: 1 },
  index_max_notes: { type: 'integer', min: 1, max: 20 },
  notes_match_threshold: { type: 'number', min: 0, max: 1, minExclusive: true },
  notes_match_n: { type: 'integer', min: 1, max: 10 },
  scrub_action: { type: 'enum', values: SCRUB_ACTIONS },
  scrub_max_items: { type: 'integer', min: 1, max: 500 },
  scrub_alarm_holds: { type: 'integer', min: 1, max: 500 },
  notes_sink: { type: 'enum', values: SINKS },
  search_log: { type: 'boolean' },
  search_log_cap_mb: { type: 'integer', min: 1, max: 1048576 },
  held_visibility: { type: 'enum', values: HELD_VIS },
  held_breaker_count: { type: 'integer', min: 1, max: 500 },
  held_breaker_share: { type: 'number', min: 0, max: 1, minExclusive: true },
  scrub_wall_s: { type: 'integer', min: 1, max: 3600 },
  review_wall_s: { type: 'integer', min: 1, max: 7200 },
  review_min_held: { type: 'integer', min: 1, max: 500 },
  review_max_age_runs: { type: 'integer', min: 1, max: 1000 },
  scrub_cost_cap_usd: { type: 'number', min: 0, max: 5, minExclusive: true },
  review_cost_cap_usd: { type: 'number', min: 0, max: 20, minExclusive: true },
};

function specOf(key) {
  if (OVERRIDES[key]) return Object.freeze({ ...OVERRIDES[key] });
  const t = typeof DEFAULTS[key];
  return Object.freeze({ type: t === 'boolean' || t === 'number' ? t : 'string', ...(DEFAULTS[key] === null ? { nullable: true } : {}) });
}

const TYPES = Object.freeze(Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, specOf(k)])));

module.exports = { REFUSED_KEYS, IGNORED_KEYS, REFUSED_WHEN_ON_KEYS, OLD_MEMORY_KEYS, SEARCH_KEYS, offValue, refusedMessage, ignoredMessage, ignoredMessages, refusedOnMessage, DEFAULTS, defaultLevers, TYPES, MODE_VALUES, parseMemoryBlock, isDefault };
