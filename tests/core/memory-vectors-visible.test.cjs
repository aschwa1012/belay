'use strict';
// memory-vectors-visible.test.cjs — which notes a search by meaning may return. It scans vectors in memory (search-candidates.cjs) and so
// skips by rules of its own, beside the SQL of the keyword search: each reader gets exactly the notes named here.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { setup, PROJECT } = require('./lifecycle-env.cjs');

let T;
before(async () => { T = await setup(); });
after(() => T.close());

test('a search by meaning hides expired and replaced notes from everyone, and refuted, pending, promoted and other open runs\' notes from agents', async () => {
  const ns = `project/${PROJECT}`;
  const live = T.note('visible live');
  const zeroTtl = T.note('visible zero ttl'); // a ttl_at of 0 is no expiry
  const newer = T.note('visible newer');
  const replaced = T.note('hidden replaced');
  const expired = T.note('hidden expired');
  const refuted = T.note('hidden refuted', { status: 'refuted' });
  const pending = T.note('hidden pending', { state: 'pending' });
  const promoted = T.note('hidden promoted');
  const otherRun = T.note('hidden other open run', { run_id: 'lc-plain' });
  T.note('hidden archived', { ns: `archive/${PROJECT}` });
  const set = (id, col, v) => T.store.p(`UPDATE memory_entries SET ${col} = ? WHERE id = ?`).run(v, id);
  set(expired, 'ttl_at', 1);
  set(zeroTtl, 'ttl_at', 0);
  set(newer, 'supersedes', replaced);
  set(promoted, 'body', JSON.stringify({ ...T.body(promoted), promoted_to: 'some-row' }));

  const found = async (caller, extra = {}) => {
    const r = await T.call(caller, 'memory.search', { query_embedding: [1, 0, 0], mode: 'semantic', namespaces: [ns], k: 100, ...extra });
    return r.results.map((x) => x.id).sort();
  };
  const agent = T.who.tool('apply'), operator = T.who.operator('apply');
  assert.deepStrictEqual(await found(agent), [live, zeroTtl, newer].sort(), 'an agent');
  const all = [live, zeroTtl, newer, refuted, pending, promoted, otherRun];
  assert.deepStrictEqual(await found(operator), [...all].sort(), 'the operator');
  assert.deepStrictEqual(await found(operator, { include_superseded: true }), [...all, replaced].sort(), 'the operator, replaced notes asked for');
});
