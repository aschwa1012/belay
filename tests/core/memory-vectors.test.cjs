'use strict';
// memory-vectors.test.cjs — the vector cache table (ADR 0050 decisions 1 and 2): the owner-only migration and its backfill,
// the mirror of every inline vector write, and the sweep on delete.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { core, sandbox, cleanup } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const MV = core('memory-vectors.cjs');
const NT = core('memory-notes.cjs');
const { retitle } = core('methods-memory-notes.cjs');

const NANO = { model: 'nano', revision: 'r1', dims: 4 };
const vec = (...a) => { const v = [...a]; while (v.length < 4) v.push(0); return v; };
const withStore = (fn) => {
  const dir = sandbox();
  const s = new Store(path.join(dir, 'memory.db'), { stamp: true });
  try { return fn(s, dir); } finally { try { s.close(); } catch { /* closed */ } cleanup(dir); }
};
const note = (s, ns, title, when, extra = {}) => {
  const body = { when, state: 'live' };
  const text = NT.keywordText({ title, when });
  return s.store({ namespace: ns, worker_id: 'w', type: 'note', text, title, body, embedding: vec(1, 0.5), embedding_model: 'nano', embedding_revision: 'r1', dim: 4, text_template: 'v2', ...extra });
};
const fact = (s, ns, text, v = vec(1, 2)) => s.store({ namespace: ns, worker_id: 'w', text, embedding: v, embedding_model: 'nano', embedding_revision: 'r1', dim: 4 });
const count = db => Number(db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n);
const rowOf = (s, id) => s.p('SELECT * FROM memory_entries WHERE id = ?').get(id);
const hashOfV2 = (title, when) => MV.embedHashOf({ title, body: { when }, text_template: 'v2', text: '' }, 'v2');
const hashOfV1 = (text) => MV.embedHashOf({ text }, 'v1');
const nanoRows = (db) => db.prepare("SELECT * FROM memory_vectors WHERE model = 'nano'").all();

test('a fresh owner store has the table, and a store that is not the owner does not create it', () => {
  withStore((s) => { assert.ok(MV.hasTable(s.db)); });
  const dir = sandbox();
  try {
    const f = path.join(dir, 'memory.db');
    const db = new DatabaseSync(f);
    db.exec('PRAGMA journal_mode=WAL');
    db.close();
    const r = new Store(f); // not the owner: no stamp
    try {
      assert.strictEqual(MV.hasTable(r.db), false);
      // a writer that is not the owner skips the mirror and still writes the row
      assert.ok(fact(r, 'project/a', 'plain').id);
      assert.strictEqual(MV.hasTable(r.db), false);
    } finally { r.close(); }
  } finally { cleanup(dir); }
});

test('the migration backfills every inline vector, keeps every row and is idempotent', () => {
  const dir = sandbox();
  try {
    const f = path.join(dir, 'memory.db');
    let s = new Store(f, { stamp: true });
    note(s, 'project/a', 'first claim', 'when one');
    fact(s, 'project/a', 'a legacy fact');
    s.store({ namespace: 'project/a', worker_id: 'w', text: 'no vector at all' });
    const before = s.count();
    s.db.exec('DROP TABLE memory_vectors');
    s.close();
    s = new Store(f, { stamp: true }); // the owner opens the old shape again and migrates
    try {
      assert.strictEqual(s.count(), before);
      const rows = s.db.prepare('SELECT * FROM memory_vectors ORDER BY template').all();
      assert.deepStrictEqual(rows.map(r => [r.model, r.model_revision, r.dims, r.template]), [['nano', 'r1', 4, 'v1'], ['nano', 'r1', 4, 'v2']]);
      assert.strictEqual(rows[1].embed_hash, hashOfV2('first claim', 'when one'));
      assert.strictEqual(rows[0].embed_hash, hashOfV1('a legacy fact'));
      assert.strictEqual(MV.migrateVectors(s.db).table, 'ready');
      assert.strictEqual(count(s.db), 2);
      assert.strictEqual(s.count(), before);
    } finally { s.close(); }
  } finally { cleanup(dir); }
});

test('dual write: insert, set, re-embed and retitle each keep the table in step with the inline vector', () => {
  withStore((s) => {
    const a = note(s, 'project/a', 'old title', 'in a case');
    assert.strictEqual(count(s.db), 1);
    assert.strictEqual(nanoRows(s.db)[0].embed_hash, hashOfV2('old title', 'in a case'));
    // a vector-less row gets one (belay memory embed)
    const bare = s.store({ namespace: 'project/a', worker_id: 'w', text: 'bare text' });
    s.tx(() => s.setEmbedding(bare.id, { embedding: vec(0, 1), embedding_model: 'nano', embedding_revision: 'r1', dim: 4, text_template: 'v1' }));
    assert.strictEqual(count(s.db), 2);
    // a re-embed under another template replaces the vector, and the old template's vector is swept
    const plain = s.store({ namespace: 'project/a', worker_id: 'w', type: 'note', text: 'plain note', title: 'plain note', body: { when: 'a trigger' }, embedding: vec(1), embedding_model: 'nano', embedding_revision: 'r1', dim: 4 });
    assert.strictEqual(count(s.db), 3);
    s.tx(() => s.replaceEmbedding(plain.id, { embedding: vec(0, 0, 1), embedding_model: 'nano', embedding_revision: 'r1', dim: 4, text_template: 'v2' }));
    assert.strictEqual(count(s.db), 3);
    assert.ok(nanoRows(s.db).some(r => r.template === 'v2' && r.embed_hash === hashOfV2('plain note', 'a trigger')));
    assert.ok(!nanoRows(s.db).some(r => r.template === 'v1' && r.embed_hash === hashOfV1('plain note')));
    // a retitle re-embeds: the new title's vector exists, the old one is gone
    s.tx(() => retitle({ store: s }, rowOf(s, a.id), 'new title', { embedding: vec(0.2, 1), embedding_model: 'nano', embedding_revision: 'r1', dim: 4, text_template: 'v2' }));
    const hashes = nanoRows(s.db).map(r => r.embed_hash);
    assert.ok(hashes.includes(hashOfV2('new title', 'in a case')));
    assert.ok(!hashes.includes(hashOfV2('old title', 'in a case')));
    assert.strictEqual(count(s.db), 3);
    // a retitle under keyword mode drops the row's vector with the row's
    s.tx(() => retitle({ store: s }, rowOf(s, a.id), 'third title', { unembedded: { code: 'x', message: 'y' } }));
    assert.ok(!nanoRows(s.db).some(r => r.embed_hash === hashOfV2('new title', 'in a case')));
    assert.strictEqual(count(s.db), 2);
  });
});

test('a delete sweeps its orphan vector, one that an older belay made with another model too; an archive move keeps it', () => {
  withStore((s) => {
    const a = note(s, 'project/a', 'one', 'when one');
    const b = note(s, 'project/a', 'two', 'when two');
    const other = { model: 'heavy', revision: 'r9', dims: 4, template: 'v2' };
    MV.putVector(s.db, other, hashOfV2('two', 'when two'), Buffer.from(new Float32Array([1, 0, 0, 0]).buffer));
    assert.strictEqual(count(s.db), 3);
    s.tx(() => s.moveRow(a.id, 'project/a', 'archive/a'));
    assert.strictEqual(count(s.db), 3, 'an archived row keeps its vectors');
    s.delete(b.id);
    assert.strictEqual(count(s.db), 1, 'both of the deleted note\'s vectors went');
    s.delete(a.id);
    assert.strictEqual(count(s.db), 0);
  });
});

test('ttl expiry sweeps the expired row\'s vector', () => {
  withStore((s) => {
    const gone = note(s, 'project/a', 'short lived', 'when it ends');
    const keep = note(s, 'project/a', 'kept', 'when kept');
    s.db.prepare('UPDATE memory_entries SET ttl_at = 1 WHERE id = ?').run(gone.id);
    assert.strictEqual(count(s.db), 2);
    assert.strictEqual(s.sweep().expired_deleted, 1);
    assert.strictEqual(count(s.db), 1);
    assert.strictEqual(MV.vectorsFor(s.db, NANO, [keep.id]).size, 1);
  });
});

test('two rows with the same text in two namespaces share one vector, and deleting one keeps it for the other', () => {
  withStore((s) => {
    const a = fact(s, 'project/a', 'shared words');
    const b = fact(s, 'project/b', 'shared words');
    assert.strictEqual(count(s.db), 1);
    s.delete(a.id);
    assert.strictEqual(count(s.db), 1, 'project/b still carries the text');
    assert.strictEqual(MV.vectorsFor(s.db, NANO, [b.id]).size, 1);
    s.delete(b.id);
    assert.strictEqual(count(s.db), 0);
  });
});
