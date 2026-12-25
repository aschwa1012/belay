'use strict';
// search-candidates.cjs — what memory.search needs beside its own steps:
//   - the candidate vectors: the resident inline vectors of the namespace cache. The vector cache (memory-vectors.cjs) is consulted only for
//     a row with no inline vector, and a store without that table has none;
//   - the search log's levers, and the rank record it keeps.
// The embedder is never required here (invariant 9).

const VT = require('./memory-vectors.cjs');
const { DEFAULTS } = require('./memory-levers.cjs');
const { DEFAULT_MODEL } = require('./models.cjs'); // a pure table
const { leversOf } = require('./methods-memory.cjs');
const SL = require('./search-log.cjs');

const RANKS_LOGGED = 50; // the search log keeps the place of at least this many results

// The search log's levers, from the built-in defaults, the run's own levers, then an internal override (tests).
function leversOfSearch(E, caller, over) {
  const run = leversOf(E, caller) || {};
  const pick = (k) => (over && over[k] !== undefined ? over[k] : run[k] !== undefined ? run[k] : DEFAULTS[k]);
  return { search_log: pick('search_log') === true, search_log_cap_mb: pick('search_log_cap_mb') };
}

// ---- candidates ---------------------------------------------------------------------------------------------------

// The { embedding_model, dim } the vectors in `ns` are under (namespace_models). Null when the namespace has nothing to compare.
const binding = (E, ns) => E.store.p('SELECT embedding_model, dim FROM namespace_models WHERE namespace = ?').get(ns) || null;
// The namespace's row count for the exact-scan ceiling. It reads the store's namespace cache, which the scan below uses too, so it adds no cost.
const countRows = (E, ns) => E.store._loadNs(ns).rows.length;

// The cache revision under which the content-keyed vectors in `ns` sit: the revision most of its rows were embedded under, ties
// broken by name (a namespace may hold rows of more than one revision; the choice is deterministic). Only the rows that lack an
// inline vector need it.
function cacheKey(E, ns, m) {
  const r = E.store.p(`SELECT COALESCE(embedding_revision, '') AS rev, COUNT(*) AS n FROM memory_entries WHERE namespace = ? AND embedding_model = ? AND dim = ?
    AND embedding IS NOT NULL GROUP BY rev ORDER BY n DESC, rev ASC LIMIT 1`).get(ns, m.embedding_model, m.dim);
  return { model: m.embedding_model, revision: r ? r.rev : '', dims: m.dim };
}

// [{ id, vec }] for the rows of `ns` the semantic scan may score, inside the caller's filter and not hidden by its gate: the resident inline
// vectors (no per-row hashing, no per-row blob read), and for a row with none (a cleared one: a v2 note found through its content vector) the
// one in memory_vectors, if any. Expiry: ttl_at 0 reads as no expiry (as the shared visibility rule does).
function candidates(E, ns, m, o) {
  const db = E.store.db, c = E.store._loadNs(ns), t = Date.now(), hidden = o.hidden;
  let allowed = null;
  if (o.filterSql.where) allowed = new Set(db.prepare(`SELECT e.id FROM memory_entries e WHERE e.namespace = ? AND ${o.filterSql.where}`).all(ns, ...o.filterSql.params).map(r => r.id));
  const live = (r) => !((r.ttl_at && r.ttl_at < t) || (!o.includeSuperseded && c.superseded.has(r.id)) || (allowed && !allowed.has(r.id)) || (hidden && hidden.has(r.id)) || (o.legacy && o.legacy.has(r.id)));
  const out = [], lacking = [];
  for (const r of c.rows) { if (!live(r)) continue; if (r.vec) out.push({ id: r.id, vec: r.vec }); else lacking.push(r.id); }
  if (lacking.length && VT.hasTable(db)) for (const [id, f] of VT.vectorsFor(db, cacheKey(E, ns, m), lacking)) out.push({ id, vec: f.vector });
  return out;
}

// ---- the search log -----------------------------------------------------------------------------------------------

// [{ id, before, after }]: the place of each of the first `cap` results. `before` and `after` were the places before and after a rerank stage
// that is gone; both stay, always equal, so a script that reads an export goes on working.
// Recorded only for a score order (another order has no relevance order); at most 200 entries.
const rankRecord = (ranked, cap, order = 'score') => (order !== 'score' ? [] : ranked.slice(0, Math.min(cap, 200)).map((h, i) => ({ id: h.id, before: i + 1, after: i + 1 })));

const logSearch = (E, caller, o) => SL.record(E, caller, { ...o, embedder: DEFAULT_MODEL });
function logIndex(E, caller, o) {
  const lv = leversOfSearch(E, caller);
  return lv.search_log && logSearch(E, caller, { kind: 'index', ...o, capMb: lv.search_log_cap_mb });
}

module.exports = { RANKS_LOGGED, leversOfSearch, binding, countRows, cacheKey, candidates, rankRecord, visibleRowFilter: VT.visibleRowFilter, logSearch, logIndex };
