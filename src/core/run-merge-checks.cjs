'use strict';
// run-merge-checks.cjs — the run's merge checks: commands the run's spec (or the project's belay.config.json `run.merge_checks`) names once, which
// every integration the run makes must pass on the merged head, beside the merged tasks' own acceptance commands and the call's own `checks`.
// Stored on the run row as JSON text (`merge_checks`); null reads as none, so a run that states none behaves as it always did.

const rows = require('./rows.cjs');
const { err } = require('./errors.cjs');
const { checkShape } = require('./integration-checks.cjs');
const L = require('./merge-checks-log.cjs');

// run.attach: null or a list of {argv, cwd?, timeout_ms?}. -> the JSON text to store, or null.
function forAttach(v, who = 'run.attach') {
  if (v === null || v === undefined) return null;
  const list = checkShape(v, who, 'merge_checks');
  if (!list.length) return null;
  return JSON.stringify(list.map((c) => ({ argv: c.argv, ...(c.cwd !== undefined ? { cwd: c.cwd } : {}), ...(c.timeout_ms !== undefined ? { timeout_ms: c.timeout_ms } : {}) })));
}

// The run's merge checks as the integration runs them: each marked `run_level`, so its row says which commands were the run's.
// A stored value that does not read as a valid list is an error, never a silent "none": the checks the run asked for would not run.
function of(E, runId) {
  const run = runId ? rows.current(E.store, 'run', runId) : null;
  if (!run || run.merge_checks == null) return [];
  let list;
  try { list = typeof run.merge_checks === 'string' ? JSON.parse(run.merge_checks) : run.merge_checks; } catch { list = null; }
  if (!Array.isArray(list)) throw err('E_INTERNAL', `the run's merge_checks cannot be read; nothing was merged (run ${runId})`, { run_id: runId });
  return list.map((c) => ({ ...c, run_level: true }));
}

// run.setMergeChecks { merge_checks, reason?, check_only? } — the orchestrator's (or the launching process's) write: replaces the run's merge checks, [] or null clears them.
// The change is recorded as a receipt (merge-checks-log.cjs: old, new, who, reason) in the same transaction as the run row. Removing a check the spec, the config or the
// operator set (a protected check, which stays protected for the life of the run) needs a `reason` (E_ARGS otherwise); adding one needs none. A run launched with
// `merge_checks_locked` refuses the orchestrator's change (E_PRECONDITION naming the operator); the operator's own change is carried out and recorded. Otherwise the
// change is carried out with no exception. A statement that names the same commands (same argv, cwd and timeout) changes nothing and records nothing: a pure reorder is
// stored in the new order, with no receipt, because the order commands run in is not a fact the record keeps.
// -> { run_id, merge_checks: [command] (what is now stored), replaced: [command] (what it replaced), recorded: { id, removed, reason? } | null (nothing to record) }. Refused
// before anything is written when the shape is wrong or the run has ended or has no row. The answer is read back from the row it wrote, never from the argument.
const stored = L.storedList;

async function set(E, caller, args) {
  if (!args || args.merge_checks === undefined) throw err('E_ARGS', 'run.setMergeChecks needs merge_checks: a list of commands, or [] to clear', { field: 'merge_checks' });
  const text = forAttach(args.merge_checks, 'run.setMergeChecks');
  let reason = args.reason;
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || !reason.trim() || reason.length > L.REASON_MAX)) throw err('E_ARGS', `run.setMergeChecks reason must be a non-empty string of at most ${L.REASON_MAX} characters`, { field: 'reason' });
  reason = reason ? reason.trim() : null;
  const prev = rows.current(E.store, 'run', caller.run_id);
  if (!prev) throw err('E_NOT_FOUND', `no run row exists for ${caller.run_id}`, { run_id: caller.run_id });
  if (prev.ended_at != null) throw err('E_ARGS', `run ${caller.run_id} has already ended`, { run_id: caller.run_id, ended_at: prev.ended_at });
  const old = stored(prev), next = text ? JSON.parse(text) : [];
  const st = L.stateOf(E, caller.run_id, old);
  const role = caller.role === 'operator' ? 'operator' : 'orchestrator';
  if (st.locked && role !== 'operator') throw err('E_PRECONDITION', 'this run was launched with merge_checks_locked: the merge checks stay as launched, and only the operator can change them, from the CLI (a launch whose spec states merge_checks); nothing was changed', { locked: true, change_by: 'operator', merge_checks: old });
  const same = L.sameSet(old, next);
  const gone = same ? [] : L.removedFrom(old, next, role === 'operator' ? new Set() : st.protectedKeys);
  if (gone.length && !reason) throw err('E_ARGS', `run.setMergeChecks: this removes ${gone.length} merge check${gone.length === 1 ? '' : 's'} the spec or the operator set (${L.labelsOf(gone).slice(0, 3).join('; ')}); say why with reason (merge_checks_reason on task_create). The change is recorded and shown to the operator`, { field: 'reason', removed: L.labelsOf(gone) });
  if (args.check_only === true) return { run_id: caller.run_id, check_only: true, merge_checks: old }; // the refusals above, nothing written
  if (same && L.sameOrder(old, next)) return { run_id: caller.run_id, merge_checks: old, replaced: old, recorded: null }; // nothing changed: no row, no receipt
  const { appendRunRow } = require('./methods-run.cjs');
  const { row, ev } = E.store.tx(() => {
    const r = appendRunRow(E, { ...prev, merge_checks: text }, E.writtenBy(caller));
    return { row: r, ev: same ? null : L.record(E, caller, { old, next, role, reason, locked: st.locked }) };
  });
  E.noteWrite();
  let m = {};
  try { m = ev ? JSON.parse(ev.message) : {}; } catch { /* the receipt is the row; its fields are read from it */ }
  return { run_id: caller.run_id, merge_checks: stored(row), replaced: old, recorded: ev ? { id: ev.id, removed: m.removed || [], ...(m.reason ? { reason: m.reason } : {}) } : null };
}

// run.attach states the list (the launching process, operator role), inside the attach's own transaction. `prevLive` is the unended row of the same run it attaches over
// (the same life), else null (a fresh life). The first statement of a life is its starting point (an `initial` receipt, written when it names checks or a lock); on a live
// run with no receipt (launched before receipts) the same list is that starting point too. A later statement that names other commands, or drops or adds the lock, is
// the operator's change and is recorded as one (`lock_change`). `locked` is the spec's merge_checks_locked. A statement that changes nothing writes nothing.
function recordAttach(E, caller, prevLive, nextText, locked) {
  const old = stored(prevLive), next = nextText ? JSON.parse(nextText) : [];
  const lock = !!locked;
  const rec = (o) => L.record(E, caller, { old, next, role: 'operator', locked: lock, ...o });
  if (!prevLive) { if (next.length || lock) rec({ old: [], initial: true }); return; }
  const st = L.stateOf(E, caller.run_id, old);
  const sameList = L.sameSet(old, next);
  if (!st.events.length) { if (next.length || lock) rec(sameList ? { initial: true } : {}); return; } // no starting point on record: this statement is it (a changed list is still a change)
  const lockChange = lock === st.locked ? null : (lock ? 'added' : 'removed');
  if (sameList && !lockChange) return;
  rec({ ...(lockChange ? { lockChange } : {}) });
}

module.exports = { forAttach, of, set, recordAttach };
