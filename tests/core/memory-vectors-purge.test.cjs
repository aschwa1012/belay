'use strict';
// memory-vectors-purge.test.cjs — the operator's archive purge removes rows for good, so it sweeps their vectors in the same
// transaction (ADR 0050 decision 2); the archive move before it kept them.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { setup, PROJECT } = require('./lifecycle-env.cjs');

let T;
before(async () => { T = await setup(); });
after(() => T.close());

const vectorsOf = () => Number(T.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n);

test('archiving keeps a note\'s vector and the operator\'s purge sweeps it', async () => {
  const a = T.note('purge vector a', {}), b = T.note('purge vector b', {});
  const start = vectorsOf();
  assert.ok(start >= 2);
  T.store.tx(() => { T.store.moveRow(a, `project/${PROJECT}`, `archive/${PROJECT}`); T.store.moveRow(b, `project/${PROJECT}`, `archive/${PROJECT}`); });
  assert.strictEqual(vectorsOf(), start, 'an archive move keeps the vectors');
  const r = await T.call(T.who.operator('apply'), 'memory.archivePurge', { ids: [a, b], confirm: true });
  assert.strictEqual(r.count, 2);
  assert.strictEqual(vectorsOf(), start - 2, 'the purge swept the two orphans');
});
