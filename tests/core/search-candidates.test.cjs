'use strict';
// search-candidates.test.cjs — the vectors memory.search compares: the resident inline vectors, with no per-row work, and the vector cache
// only for a row that lacks one; a request cannot choose how it is searched.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { setup, PROJECT } = require('./lifecycle-env.cjs');
const SC = require('../../src/core/search-candidates.cjs');
const { search } = require('../../src/core/memory-search.cjs');

let T, notes;
const FIX = [[1, 0, 0], [0.9, 0.436, 0], [0.7, 0.714, 0], [0.2, 0.98, 0], [0, 1, 0], [0.6, 0, 0.8]];
before(async () => { T = await setup(); notes = FIX.map((v, i) => T.note(`tier fixture ${i}`, { vec: v })); });
after(() => T.close());

const NS = `project/${PROJECT}`;
const ask = (args = {}, internal) => search(T.E, T.who.operator('plain'), { namespaces: [NS], query_embedding: [1, 0, 0], embedding_model: 'm', mode: 'semantic', k: 20, ...args }, internal);
const ids = (r) => r.results.map(x => x.id);

// Counts the work a search does: sha256 hashing and memory_vectors statement calls.
function spy() {
  const n = { hashes: 0, vectorCalls: 0 };
  const createHash = crypto.createHash, prepare = T.store.db.prepare.bind(T.store.db);
  crypto.createHash = (...a) => { n.hashes++; return createHash(...a); };
  T.store.db.prepare = (sql) => {
    const st = prepare(sql);
    if (!/FROM memory_vectors/.test(sql)) return st; // reads of the table (its existence check is not one)
    return new Proxy(st, { get: (t, k) => (['get', 'all', 'iterate', 'run'].includes(k) ? (...a) => { n.vectorCalls++; return t[k](...a); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
  };
  return { n, stop() { crypto.createHash = createHash; delete T.store.db.prepare; } };
}

test('the inline scores come back in order, and a second search does no hashing and reads no memory_vectors', async () => {
  const first = await ask();
  assert.strictEqual(first.scanned, FIX.length);
  assert.deepStrictEqual(ids(first), notes.map((id, i) => ({ id, s: FIX[i][0] })).sort((a, b) => b.s - a.s).map(x => x.id));
  const s = spy();
  try {
    const second = await ask();
    assert.deepStrictEqual(ids(second), ids(first));
    assert.deepStrictEqual(s.n, { hashes: 0, vectorCalls: 0 }, 'every row has an inline vector: the fast path does no per-row work');
  } finally { s.stop(); }
});

test('a row with no inline vector but a cached content vector is still found (the cleared v2 note case)', async () => {
  const id = T.note('tier cleared inline', { vec: [1, 0, 0] });
  T.store.db.prepare('UPDATE memory_entries SET embedding = NULL, embedding_model = NULL, embedding_revision = NULL, dim = NULL WHERE id = ?').run(id);
  T.store.cache.clear();
  try {
    const r = await ask();
    assert.ok(ids(r).includes(id), 'found through the cache');
    assert.strictEqual(r.scanned, FIX.length + 1);
    assert.strictEqual(r.results.find(x => x.id === id).score, 1);
  } finally { T.store.delete(id); }
});

test('mixed revisions in one namespace: every inline vector is scanned, and the cache revision is the most common, ties by name', async () => {
  const ranked = ids(await ask());
  const set = (rev, list) => { for (const id of list) T.store.db.prepare('UPDATE memory_entries SET embedding_revision = ? WHERE id = ?').run(rev, id); T.store.cache.clear(); };
  const m = { embedding_model: 'm', dim: 3 };
  try {
    set('r2', notes.slice(0, 2));
    assert.deepStrictEqual(ids(await ask()), ranked, 'the same answer with two revisions');
    assert.strictEqual(SC.cacheKey(T.E, NS, m).revision, 'r', 'four rows of r beat two of r2');
    set('r2', notes.slice(0, 3));
    assert.strictEqual(SC.cacheKey(T.E, NS, m).revision, 'r', 'three and three: the smaller name');
    set('r2', notes.slice(0, 4));
    assert.strictEqual(SC.cacheKey(T.E, NS, m).revision, 'r2');
  } finally { set('r', notes); }
});

test('a request cannot choose how it is searched: a tier or a profile in the arguments is ignored', async () => {
  const plain = await ask();
  assert.deepStrictEqual(await ask({ tier: { embedder: 'heavy/x', dims: 3, reranker: 'fake/rr', depth: 5 }, profile: 'gpu-balanced' }), plain);
});
