'use strict';
// merge-checks-log.cjs — the record of the run's merge checks (run-merge-checks.cjs): every change to the list, who made it and why, as `merge_checks` receipts
// in the memory_event ledger (the table the run manager's `run_done` receipt already lives in; append-only, no new table or column).
//
// One receipt per statement of the list: `message` is JSON { old, new, role, by, reason?, removed, locked, lock_change?, initial? }. The launching process's first
// statement of a life's list (`initial: true`) is the starting point, not a change; a later statement by the launcher (a relaunch that states another list, or
// drops or adds the lock: `lock_change` 'removed' or 'added') and every `run.setMergeChecks` that changes the list is a change. `locked` is the run spec's
// `merge_checks_locked`, carried forward by each receipt: a locked run refuses the orchestrator's change.
//
// A LIFE is the span of a run id from a fresh attach (or one over an ended row) to its end; a re-attach of a live run is the same life. The receipts, the lock and the
// count of changes belong to the life whose launch stated them: a reader takes the receipts written since the life began (`lifeStartOf`), so a later life that states
// nothing has no lock and no changes. A re-attach of a LIVE run that omits `merge_checks` changes nothing: the list and the lock stand.
//
// PROTECTED checks are the ones the spec, the config or the operator set: removing one needs a reason. They are derived, never stored: the list the life started with
// (the first receipt's, or the stored list itself when there is no receipt: a store that lost them, or a run launched before receipts, fails closed, not open) and every
// list the operator stated since. A check once protected stays protected for the life, whatever the orchestrator removed and re-added.

const CD = require('./check-dedup.cjs');

const KIND = 'merge_checks';
const REASON_MAX = 500;
const missing = (e) => /no such table/i.test(String(e && e.message));
const keyOf = (c) => CD.keyOf(c.argv, c.cwd || '.');
const sigOf = (c) => JSON.stringify([keyOf(c), c.timeout_ms == null ? null : c.timeout_ms]); // a command, where it runs and how long it may take: what a statement of the list can change
const labelsOf = (list) => CD.labels(list.map((c) => ({ argv: c.argv })), 100);
// The same checks in any order: the order commands run in is not a fact belay records (the call's budget is shared, so it can decide which one starves, but not which ones run).
const sameSet = (a, b) => JSON.stringify(a.map(sigOf).sort()) === JSON.stringify(b.map(sigOf).sort());
const sameOrder = (a, b) => JSON.stringify(a.map(sigOf)) === JSON.stringify(b.map(sigOf));

// The time the run's present life began: the first row after the last ended row that a live row follows (as lifePids reads a life), 0 for a run with no row.
function lifeStartOf(hist) {
  let start = 0;
  for (let i = 0; i + 1 < hist.length; i++) if (hist[i].ended_at != null && hist[i + 1].ended_at == null) start = i + 1;
  return hist.length ? Number(hist[start].written_at) || 0 : 0;
}
function lifeStart(E, runId) {
  try { return lifeStartOf(E.store.p('SELECT ended_at, written_at FROM run WHERE id = ? ORDER BY seq').all(runId)); } catch (e) { if (missing(e)) return 0; throw e; }
}

function parse(row) {
  let m;
  try { m = JSON.parse(row.message); } catch { return null; }
  if (!m || typeof m !== 'object' || !Array.isArray(m.old) || !Array.isArray(m.new)) return null;
  return { at: row.written_at, seq: row.seq, ...m, reason: typeof m.reason === 'string' ? m.reason : null, initial: m.initial === true, locked: m.locked === true, removed: Array.isArray(m.removed) ? m.removed : [], lock_change: m.lock_change || null };
}

// -> the life's receipts in write order, unreadable ones left out. The kind is a literal so the partial index ix_memory_event_merge_checks serves the read.
function eventsOf(E, runId, since = 0) {
  if (!runId) return [];
  try { return E.store.p("SELECT seq, message, written_at FROM memory_event WHERE run_id = ? AND kind = 'merge_checks' AND ok = 1 AND written_at >= ? ORDER BY seq").all(runId, since).map(parse).filter(Boolean); } catch (e) { if (missing(e)) return []; throw e; }
}

// The keys of the protected checks (see above). `current`: the stored list now.
function protectedKeys(events, current = []) {
  if (!events.length) return new Set(current.map(keyOf));
  const prot = new Set();
  events.forEach((e, i) => {
    if (i === 0 && !e.initial) for (const c of e.old) prot.add(keyOf(c)); // a life whose first receipt is a change: its old list was the launch's
    if (e.role === 'operator') for (const c of e.new) prot.add(keyOf(c));
  });
  return prot;
}

// -> { locked, changes: [the non-initial receipts], protectedKeys, events }
function stateOf(E, runId, current = []) {
  const events = eventsOf(E, runId, lifeStart(E, runId));
  return { events, changes: events.filter((e) => !e.initial), locked: events.length ? events[events.length - 1].locked : false, protectedKeys: protectedKeys(events, current) };
}

// What a change takes away: the checks of `old` that `next` no longer holds, among those `prot` protects (all of `old` when prot is null).
function removedFrom(old, next, prot) {
  const now = new Set(next.map(keyOf));
  return old.filter((c) => !now.has(keyOf(c)) && (!prot || prot.has(keyOf(c))));
}

// Writes the receipt (in the caller's transaction when there is one). `role`: the role that made the change; `caller`: the core caller.
function record(E, caller, { old, next, role, reason, locked, initial = false, lockChange = null }) {
  const removed = initial ? [] : removedFrom(old, next, null); // every check the statement no longer holds, not only the protected ones
  const msg = { old, new: next, role, by: E.writtenBy(caller), ...(reason ? { reason: require('./redact.cjs').redact(String(reason)).text.slice(0, REASON_MAX) } : {}), removed: labelsOf(removed), locked: !!locked, ...(lockChange ? { lock_change: lockChange } : {}), ...(initial ? { initial: true } : {}) };
  return require('./methods-ledger.cjs').recordEventSync(E, caller, { kind: KIND, run_id: caller.run_id, message: JSON.stringify(msg) }, { prescrubbed: true });
}

const storedList = (runRow) => { try { const v = runRow && runRow.merge_checks; const l = v == null ? [] : (typeof v === 'string' ? JSON.parse(v) : v); return Array.isArray(l) ? l : []; } catch { return []; } };

// The run's checks as `status` shows them. null when the run has none, no change and no lock: a run that never had merge checks reads as it always did.
function statusOf(E, runRow) {
  if (!runRow) return null;
  const cur = storedList(runRow);
  const st = stateOf(E, runRow.id, cur);
  if (!cur.length && !st.changes.length && !st.locked) return null;
  const last = st.changes[st.changes.length - 1];
  return {
    current: labelsOf(cur), changes: st.changes.length, ...(st.locked ? { locked: true } : {}),
    ...(last ? { last_change: { at: last.at, by: last.by, role: last.role, removed: last.removed.length, ...(last.lock_change ? { lock_change: last.lock_change } : {}), ...(last.reason ? { reason: last.reason } : {}) } } : {}),
  };
}

// The summary the done record carries when the list changed: "merge checks changed N times during the run" and the last reason. `events`: the life's parsed receipts.
function doneNote(events) {
  const ch = events.filter((e) => !e.initial);
  if (!ch.length) return null;
  const last = ch[ch.length - 1];
  const removed = ch.reduce((s, e) => s + e.removed.length, 0);
  const unlocked = ch.some((e) => e.lock_change === 'removed');
  const lastReason = [...ch].reverse().find((e) => e.reason);
  return {
    changes: ch.length, removed, ...(unlocked ? { unlocked: true } : {}),
    text: `merge checks changed ${ch.length} time${ch.length === 1 ? '' : 's'} during the run${removed ? `, ${removed} removed` : ''}${unlocked ? ', the lock was removed' : ''}${lastReason ? `; last reason: ${lastReason.reason}` : ''}`,
    last: { at: last.at, by: last.by, role: last.role, ...(last.reason ? { reason: last.reason } : {}) },
  };
}

module.exports = { KIND, REASON_MAX, eventsOf, stateOf, protectedKeys, removedFrom, record, statusOf, doneNote, labelsOf, keyOf, sigOf, sameSet, sameOrder, lifeStartOf, lifeStart, storedList, parse };
