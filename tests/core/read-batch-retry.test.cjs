'use strict';
// read-batch-retry.test.cjs — a read command's batch (core.readBatch) commits to the owner at its first read and never falls back to an older copy: if the owner then fails to
// answer a later read, the batch fails E_OWNER_LOST. The suite saw `belay notices` print nothing on stdout (its error goes to stderr) when that happened to a paused run's owner on a
// loaded host. The core now takes such a batch again once: the owner is then marked unresponsive or gone, and the second attempt reads one copy of the store.
// A seam, not load: the owner answers the first read and not the second.

const { test } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');

test('a batch whose owner answers its first read and then does not is taken again once, from the copy; a second loss is an error', async () => {
  const dir = sandbox();
  let c = null;
  try {
    c = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
    await c.shutdownOwner(); // the batch below is served by the copy; the seam stands in for the owner
    let attempts = 0; let reads = 0;
    c._tryOwner = async () => {
      reads += 1;
      if (attempts === 1 && reads === 1) return { ok: true, value: { runs: [] } }; // first attempt, first read: the owner answers
      return { ok: false, unresponsive: null }; // every other read: no answer
    };
    const out = await c.readBatch(async () => {
      attempts += 1; reads = 0;
      const a = await c.run.list({});
      const b = await c.run.list({}); // the second read of the first attempt: the owner did not answer -> E_OWNER_LOST -> the batch runs again
      return { a, b, attempts };
    });
    assert.strictEqual(out.attempts, 2, 'the batch ran twice');
    assert.ok(Array.isArray(out.a.runs) && Array.isArray(out.b.runs));

    let tries = 0;
    c._tryOwner = async () => { tries += 1; return tries % 2 === 1 ? { ok: true, value: { runs: [] } } : { ok: false, unresponsive: null }; };
    let ran = 0;
    await assert.rejects(c.readBatch(async () => { ran += 1; await c.run.list({}); await c.run.list({}); }), (e) => e.code === 'E_OWNER_LOST');
    assert.strictEqual(ran, 2, 'once, not for ever');
  } finally { if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } await c.close(); } cleanup(dir); }
});

test('a batch that fails for any other reason is not taken again', async () => {
  const dir = sandbox();
  let c = null;
  try {
    c = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
    let ran = 0;
    await assert.rejects(c.readBatch(async () => { ran += 1; throw Object.assign(new Error('x'), { code: 'E_INTERNAL' }); }), /x/);
    assert.strictEqual(ran, 1);
  } finally { if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } await c.close(); } cleanup(dir); }
});
