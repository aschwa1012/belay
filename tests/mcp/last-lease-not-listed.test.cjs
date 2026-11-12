'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// last-lease-not-listed.test.cjs — the core's task view gains `last_lease` (for belay's own reads); the orchestrator's task_list answers, a listing and
// a detail read, are byte for byte what they were: the field is dropped there. Pure: a row is built by hand, no store.

const test = require('node:test');
const assert = require('node:assert');
const V = require('../../src/mcp/views.cjs');
const { nine } = require('./lean-fixture.cjs');

const bytes = (x) => Buffer.byteLength(JSON.stringify(x));

test('task_list (listing and task_ids detail) drops last_lease: the answer is the same size with or without it', async () => {
  const rows = nine();
  const withLast = nine().map((t) => ({ ...t, last_lease: { id: 'lease-1', holder: 'w1', holder_role: 'worker', granted_at: 1, released_at: 2, reason: null } }));
  for (const args of [{}, { task_ids: rows.map((t) => t.id) }]) {
    const a = await V.viewed('task_list', args, async () => ({ tasks: rows }));
    const b = await V.viewed('task_list', args, async () => ({ tasks: withLast }));
    assert.strictEqual(bytes(b), bytes(a), 'no byte added to a task_list answer');
    for (const t of b.tasks) assert.ok(!('last_lease' in t));
  }
});
