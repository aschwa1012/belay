'use strict';
// read-retry.cjs — a read command's batch (core.readBatch) commits to the owner at its first read and, by design, never falls back to an older copy: if the owner
// stops between two of its reads (a run ending shuts its owner down) the batch fails E_OWNER_LOST. The command's reads are then taken again once: with the owner gone
// they come from one copy of the store, with one still answering they come from it. Only that error is retried, once; anything else is the command's own failure.

async function retry(fn) {
  try { return await fn(); } catch (e) {
    if (e && e.code === 'E_OWNER_LOST') return fn();
    throw e;
  }
}

module.exports = { retry };
