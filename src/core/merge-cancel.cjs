'use strict';
// merge-cancel.cjs — the end of a run does not wait for a merge's checks. They run in the store owner, which is the run's own process, so
// without this they went on after the run had ended, for as long as the suite takes, and by then the store was closed and their result was lost.
// The run's close calls endAll once its adapter and workers are gone and while the store is open: the check running now is killed by its
// live child handle, the rest do not start, and each merge writes its row, with those checks `passed: null`, `not_finished` and
// `cancelled`. A git call in progress is never killed: the merge goes on to its row. From then on this owner starts no merge.
// In-process only, and one-way for the owner's life, as closeReviewClaims.

const { err } = require('./errors.cjs');
const { createCancel } = require('./evaluate.cjs');
const EC = require('./evaluate-cancel.cjs');

const WHY = 'the run ended first';
const ending = () => err('E_BUSY', 'the run that owns the store is ending, so this merge was not started; nothing was merged', { op: 'integrate', run_ending: true });

// Runs one integration.merge under a cancel token that endAll reaches: fn({ cancel, slotKey }), `slotKey` its name in the queue for an evaluation slot.
async function within(E, fn) {
  const owner = E.owner;
  if (!owner) return fn({ cancel: null, slotKey: null });
  if (owner.mergesEnded) throw ending();
  const m = { cancel: createCancel(), slotKey: `merge:${require('./rows.cjs').newId()}`, done: null };
  m.cancel.watch = (child) => { m.cancel.live.add(child); child.once('exit', () => m.cancel.live.delete(child)); if (m.cancel.cancelled) m.cancel.cancel(m.cancel.by); }; // one started as the end came is ended too
  owner.mergeCalls = (owner.mergeCalls || new Set()).add(m);
  const p = fn(m);
  m.done = p.then(() => {}, () => {});
  try { return await p; } finally { owner.mergeCalls.delete(m); }
}

// -> { cut, done }: how many merges were still running, and a promise that resolves once each has written its row or failed.
function endAll(owner) {
  if (!owner) return { cut: 0, done: Promise.resolve() };
  owner.mergesEnded = true;
  const live = [...(owner.mergeCalls || [])];
  const stopped = live.map((m) => { EC.leaveQueue(m.slotKey, ending()); return m.cancel.cancel('the end of the run'); });
  return { cut: live.length, done: Promise.allSettled([...stopped, ...live.map((m) => m.done)]).then(() => {}) };
}

// The fields of a check the end of the run stopped or kept from starting: neither passed nor failed.
const CUT = Object.freeze({ passed: null, not_finished: true, cancelled: true });
const isCut = (cancel) => !!(cancel && cancel.cancelled);
// For a merge that has written nothing yet: just before it queues for a slot, where endAll cannot find it, and again once it has one.
const refuseCut = (cancel) => { if (isCut(cancel)) throw ending(); };

module.exports = { within, endAll, isCut, refuseCut, CUT, WHY };
