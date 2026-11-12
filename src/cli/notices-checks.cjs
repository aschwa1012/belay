'use strict';
// notices-checks.cjs — the changes to a run's merge checks, as notices. Derived on read from the run's `merge_checks` receipts (core.memory.events, a plain
// read; src/core/merge-checks-log.cjs writes them): nothing is written and nothing wakes.
//
//   merge_checks_changed   one per change after the launch's own list (the launch's first statement is not one): who (role, and the run's orchestrator
//                          by the receipt's writer), the checks removed and the list now in force, and the reason when one was given.
//
// A merge's own notice (notices-merges.cjs) says how many of the run's merge checks ran on its merged head; `ranNone` is what makes it say "none" in a run whose
// list was ever changed (a run that never had a change reads as it always did).

const CD = require('../core/check-dedup.cjs');

const cut = (s, n) => { const x = String(s == null ? '' : s); return x.length > n ? `${x.slice(0, n - 3)}...` : x; };
const label = (list) => CD.labels(list.map((c) => ({ argv: Array.isArray(c && c.argv) ? c.argv : [] })), 100);

function parse(ev) {
  let m;
  try { m = JSON.parse(ev.message); } catch { return null; }
  return m && typeof m === 'object' && Array.isArray(m.old) && Array.isArray(m.new) ? m : null;
}

// -> the change events of the run (oldest first), and whether any change exists.
function changeEvents(ledger, runId, lifeStart = 0) {
  const out = [];
  for (const e of ledger || []) {
    if (e.kind !== 'merge_checks' || !e.ok || Number(e.written_at) < lifeStart) continue; // an earlier life's receipt is not this life's change
    const m = parse(e);
    if (!m || m.initial === true) continue;
    const removed = Array.isArray(m.removed) ? m.removed : [];
    out.push({
      kind: 'merge_checks_changed', ts: Number(e.written_at), run_id: runId, by: m.by || null, role: m.role || null,
      old: label(m.old), new: label(m.new), removed, reason: typeof m.reason === 'string' ? m.reason : null, locked: m.locked === true, lock_change: m.lock_change || null,
      source: `memory_event ${e.id}`,
    });
  }
  return out;
}

function summaryOf(e) {
  if (e.lock_change && !e.removed.length && e.old.join('|') === e.new.join('|')) return `merge checks ${e.lock_change === 'removed' ? 'UNLOCKED' : 'LOCKED'} by the ${e.role || 'unknown'} (${cut(e.by, 60)}); the list is unchanged (${e.new.length}); ${e.reason ? `reason: ${cut(e.reason, 300)}` : 'no reason given'}`;
  const names = e.new.length ? e.new.slice(0, 4).join('; ') + (e.new.length > 4 ? `; and ${e.new.length - 4} more` : '') : 'none';
  const gone = e.removed.length ? `removed ${e.removed.slice(0, 3).map((x) => cut(x, 80)).join('; ')}${e.removed.length > 3 ? `; and ${e.removed.length - 3} more` : ''}; ` : '';
  const added = e.new.filter((n) => !e.old.includes(n));
  const lock = e.lock_change ? `${e.lock_change === 'removed' ? 'the lock was removed' : 'the list was locked'}; ` : '';
  return `merge checks changed by the ${e.role || 'unknown'} (${cut(e.by, 60)}): ${lock}${gone}${added.length ? `added ${added.slice(0, 3).map((x) => cut(x, 80)).join('; ')}; ` : ''}now ${e.new.length} (${names}); ${e.reason ? `reason: ${cut(e.reason, 300)}` : 'no reason given'}`;
}

module.exports = { changeEvents, summaryOf };
