'use strict';
// done-log.cjs — the run's `last_done`: the full result the done wake summarised, recorded by the run manager as a `run_done` receipt when it sends that wake
// and read back here for `status`. A read of the ledger: it claims nothing and waits for nothing, so it works after the wake was delivered (the wake itself is
// delivered once, and the wait never returns a wake already delivered). No key for a run that has not been told it is done.
//
// A plain status call carries a small `last_done`: the counts, the key and its short ref (the wake line ends `#<ref>`), whether it is `current`, and each list cut to
// LIST_CAP entries with its true count beside it. The whole record is `status { done_full: true }`.
// `current` is false when the run has more tasks or integrations than the result was built from (a later task, fix or merge), so a result is never read as the present one
// after the run moved on; a write to an existing row (a worktree removal, a sweep) leaves it true. null for a record that carries no basis. Two indexed counts.

const crypto = require('node:crypto');

const LIST_CAP = 20;
const missing = (e) => /no such table/i.test(String(e && e.message));
const refOf = (key) => crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 6);

function compact(s) {
  const out = { ...s };
  const cut = (v) => (Array.isArray(v) && v.length > LIST_CAP ? v.slice(0, LIST_CAP) : v);
  if (Array.isArray(s.follow_ups)) { out.follow_ups = cut(s.follow_ups); out.follow_ups_count = s.follow_ups.length; }
  if (Array.isArray(s.not_merged)) { out.not_merged = cut(s.not_merged); out.not_merged_count = s.not_merged.length; }
  if (s.should_fix_open && Array.isArray(s.should_fix_open.tasks)) out.should_fix_open = { ...s.should_fix_open, tasks: cut(s.should_fix_open.tasks), tasks_count: s.should_fix_open.tasks.length, ...(Array.isArray(s.should_fix_open.reviews) ? { reviews: cut(s.should_fix_open.reviews) } : {}) };
  return out;
}

function countOf(E, table, runId) { // distinct ids of the run: ix_task_run and ix_integration_run answer it without a scan
  try { const r = E.store.p(`SELECT COUNT(DISTINCT id) AS n FROM ${table} WHERE run_id = ?`).get(runId); return r ? Number(r.n) : 0; } catch (e) { if (missing(e)) return 0; throw e; }
}

// -> { last_done: { at, key, ref, current, ...summary } } or {}
function statusOf(E, runId, { full = false } = {}) {
  if (!runId) return {};
  let row;
  try { row = E.store.p("SELECT key, message, written_at FROM memory_event WHERE run_id = ? AND kind = 'run_done' ORDER BY seq DESC LIMIT 1").get(runId); } catch (e) { if (missing(e)) return {}; throw e; }
  if (!row) return {};
  let summary = null;
  try { summary = JSON.parse(row.message); } catch { /* an unreadable message is reported as such below */ }
  if (!summary || typeof summary !== 'object') return { last_done: { at: row.written_at, key: row.key, ref: refOf(row.key), current: null, unreadable: true } };
  const b = summary.basis;
  const current = b && Number.isFinite(b.tasks) ? countOf(E, 'task', runId) === b.tasks && countOf(E, 'integration', runId) === (b.integrations || 0) : null;
  return { last_done: { at: row.written_at, key: row.key, ref: refOf(row.key), current, ...(full ? summary : compact(summary)) } };
}

module.exports = { statusOf, refOf, compact, LIST_CAP };
