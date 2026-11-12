'use strict';
// step-log.cjs — every row of a run's policy step log, read in pages, at a cost that does not grow with the log's age (0.5.0, scale).
// policy.list answers the OLDEST 500 rows by default and at most 2,000 a call, so a reader that takes one call never sees the rows of a
// long run's later steps (an exception at row 550 never halted its task). This reader keeps what it has read. A read asks for the rows
// after the newest one it holds, and for the rows it holds that can still change, by seq:
//   - `started` changes when the step finishes;
//   - `skipped` with E_PAUSED or E_NOT_NOW is reopened by the next claim of its trigger (core/policy-steps.cjs claim);
//   - `done`, `exception`, `superseded` and every other `skipped` are final (finish only moves a `started` row).
// A skipped row is final once policy.list says so (`final`: its trigger is a version of a row written since, so no claim can reopen it); until then it stays in the by-seq set: that set is the
// open rows, not the log, and a read costs the new rows plus the open ones however many rows came before. Reads are serialised, so a slow
// read can never lay an older state of a row over a newer one. A failed call throws and leaves the cache as it was.

const PAGE = 2000; // policy.list's most rows a call (core/policy-steps.cjs LIST_MAX)
const MAX_PAGES = 5000;
const REOPENS = /^E_(PAUSED|NOT_NOW)/;
const settled = (r) => r.outcome === 'done' || r.outcome === 'exception' || r.outcome === 'superseded' || (r.outcome === 'skipped' && (!REOPENS.test(r.error || '') || r.final === true)); // `final`: policy.list says no claim can reopen it (core/policy-steps.cjs pastVersion)
const seqOf = (r) => Number(r.seq);
const mixed = () => Object.assign(new Error('the step log mixed rows with and without a seq'), { code: 'E_INTERNAL' });

// `list(args)`: policy.list over some core, `{ since_seq, limit }` or `{ seqs }` -> { rows }. -> { read(), reads() }.
function createStepLog(list) {
  const rows = new Map(); // seq -> row
  const open = new Set(); // seqs of the rows held that can still change
  let newest = 0; let calls = 0; let chain = Promise.resolve();
  async function load() {
    const fresh = []; let since = newest;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_PAGES) throw Object.assign(new Error(`the step log has more than ${MAX_PAGES * PAGE} rows after seq ${newest}; it was not read whole`), { code: 'E_INTERNAL' });
      calls += 1;
      const got = ((await list({ since_seq: since, limit: PAGE })) || {}).rows || [];
      fresh.push(...got);
      const last = got.length ? seqOf(got[got.length - 1]) : since;
      if (got.length < PAGE || !(last > since)) break;
      since = last;
    }
    const numbered = fresh.filter((r) => Number.isFinite(seqOf(r))).length;
    if (numbered && numbered !== fresh.length) throw mixed();
    if (fresh.length && !numbered) { // rows with no seq cannot be keyed or paged: nothing is kept, and the answer is as given (the whole log: the cursor never moves)
      if (rows.size) throw mixed();
      return fresh;
    }
    const got = new Set(fresh.map(seqOf)); const again = [];
    const held = [...open].filter((s) => !got.has(s));
    for (let i = 0; i < held.length; i += PAGE) {
      calls += 1;
      again.push(...(((await list({ seqs: held.slice(i, i + PAGE) })) || {}).rows || []).filter((r) => open.has(seqOf(r))));
    }
    for (const r of [...fresh, ...again]) {
      const s = seqOf(r);
      rows.set(s, r); // a re-set keeps its place: insertion order is seq order
      if (s > newest) newest = s;
      if (settled(r)) open.delete(s); else open.add(s);
    }
    return [...rows.values()];
  }
  const read = () => { const p = chain.then(load); chain = p.then(() => {}, () => {}); return p; };
  return { read, reads: () => calls };
}

module.exports = { createStepLog, settled, PAGE };
