'use strict';
// read-batch.cjs — core.readBatch(fn): every read `fn` makes is served from ONE source, chosen by its first read (index.cjs _read): the owner if it answers, otherwise one copy of the
// store (taken at that read, deleted when `fn` settles). A batch on the copy never asks the owner again; a batch on the owner whose owner stops answering throws E_OWNER_LOST.
// A batch that began on the owner and lost it that way is taken again ONCE from the top, on a fresh batch: its reads are idempotent (a batch is for read calls only; a write is
// never part of one), so a view built from a second attempt is as consistent as the first. What the second attempt reads from depends on the owner: if it is gone, or the
// failed read marked it unresponsive, the first read finds no answering owner and the batch reads one copy; if the owner answers again, the batch is served by it. A second
// loss is the error. Nothing else is retried.

async function run(core, fn) {
  if (core._batch) return fn();
  for (let attempt = 0; ; attempt += 1) {
    let finish;
    const batch = core._batch = { source: null, fallback: null, store: null, copy: null, done: new Promise((r) => { finish = r; }) };
    try { return await fn(); }
    catch (e) { if (attempt === 0 && batch.source === 'owner' && e && e.code === 'E_OWNER_LOST') continue; throw e; }
    finally { core._batch = null; finish(); if (batch.copy) await batch.copy.catch(() => {}); }
  }
}

module.exports = { run };
