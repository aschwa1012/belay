'use strict';
// status-steps.cjs: `status { steps_since: <seq> }` adds the run's policy steps after that seq, one line each in the digest's own form (run-digest.cjs lineOf, with
// the result of a finished step), so the steps a wake line had no room for can be read. A read and nothing else: no digest is claimed, no marker written, so a later wake
// may show a step this answer already did.
//
// Paging: rows are taken oldest first. A finished step is a line, and so is a step waiting for a busy worker (its "waiting for" line, as the digest shows it). The page
// ends where the next line would pass the digest's cap (2,048 bytes); the first line always shows, so a page always moves. `last_seq` is the seq of the last row the page
// went through, `not_shown` the rows after it, so a reader pages forward with steps_since = last_seq until not_shown is 0.
// A row that is not finished (a step still running, a skip the executor may reopen, a claim its claimant left) is passed, never waited for, and its seq is named in
// `unfinished` (at most UNFINISHED_MAX, `unfinished_more` counts the rest). Such a step can finish later, in place under its own seq, and a page already past it does not
// show it again: a reader looks at it with steps_since = seq - 1. A wait that is shown is listed in `unfinished` too, since it changes when the wait ends.

const D = require('../run/run-digest.cjs');
const { withResults } = require('../run/digest-result.cjs');

const LOOKUPS = 80; // the most lines whose result is looked up a call: more than the cap can hold (a line is at least 25 bytes)
const UNFINISHED_MAX = 20;

// `call(method, args)`: a core call as the caller's role. -> the answer with `steps`.
async function add(answer, call, runId, since) {
  const core = { policy: { list: ({ run_id: id, ...a }) => call('policy.list', id == null ? a : { ...a, run_id: id }) }, task: { get: (a) => call('task.get', a) }, integration: { get: (a) => call('integration.get', a) } };
  const rows = await D.listSteps(core, runId, since);
  const shows = (r) => D.finished(r) || !!D.waitOf(r);
  let end = 0; let want = 0; // the rows this call goes through: up to the LOOKUPS-th line
  while (end < rows.length && want < LOOKUPS) { if (shows(rows[end])) want += 1; end += 1; }
  const got = await withResults(core, rows.slice(0, end), D.finished);
  const lines = []; const unfinished = []; let used = 0; let gone = 0;
  for (; gone < got.length; gone += 1) {
    const r = got[gone];
    if (shows(r)) {
      const line = D.lineOf(r);
      const need = Buffer.byteLength(line, 'utf8') + 1;
      if (lines.length && used + need > D.CAP_BYTES) break;
      lines.push(line); used += need;
    }
    if (!D.finished(r)) unfinished.push(Number(r.seq));
  }
  const last = gone ? Number(got[gone - 1].seq) : since;
  const out = { since_seq: since, last_seq: last, total: rows.length, not_shown: rows.length - gone, lines, unfinished: unfinished.slice(0, UNFINISHED_MAX) };
  if (unfinished.length > UNFINISHED_MAX) out.unfinished_more = unfinished.length - UNFINISHED_MAX;
  return { ...answer, steps: out };
}

module.exports = { add };
