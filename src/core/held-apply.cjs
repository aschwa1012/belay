'use strict';
// held-apply.cjs — the two settlements that end a hold, inside the caller's transaction: archive (the note leaves for archive/<project>) and release
// (its reports are settled and it is live again, not verified). The operator's settle and the orchestrator's decision on a note handed to it
// (held-hand-over.cjs) are the same change made by another hand; `by` is recorded on the hold, the note and the archive.

const { err } = require('./errors.cjs');
const { loadNote } = require('./memory-facts.cjs');
const { archiveNote } = require('./memory-archive.cjs');
const N = require('./methods-memory-notes.cjs');
const { reportKey } = require('./report-marks.cjs');
const R = require('./memory-review-common.cjs');

// Every report on the hold (the new ones by key, a legacy report_confirmed one by its entry on the note).
function reportKeys(note, held) {
  const keys = new Set((held.b.reports || []).map((r) => r.key).filter(Boolean));
  if (held.b.report) {
    const w = (note.b.reported_wrong || []).find((x) => x && x.task_id === held.b.report.task_id && x.at === held.b.report.at);
    if (w) keys.add(reportKey(w));
  }
  return [...keys];
}

// `hold`: { id, b }, `note`: loadNote's, both read in this transaction. `run_id`: the deciding run, when a run decided.
function applyIn(E, { hold, project, note, action, reason, by, run_id = null, at, receipt }) {
  const isUns = hold.b.kind === 'unsupported';
  const entry = (outcome, extra = {}) => ({ receipt, at, by, ...(run_id ? { run_id } : {}), action, outcome, reason, ...extra });
  if (action === 'archive') {
    if (isUns) throw err('E_PRECONDITION', `note ${note.id} is queued as unsupported: it carries no warning, so there is nothing to archive it for; release it (still unsupported) or re-offer it`, { id: note.id });
    const kept = hold.b.kind === 'duplicate' && hold.b.of ? loadNote(E, hold.b.of) : (hold.b.relation === 'refines' && hold.b.of ? loadNote(E, hold.b.of) : null);
    const done = archiveNote(E, project, note, {
      kind: hold.b.kind, of: hold.b.of || null, ground: hold.b.ground || null, reason, cites: [], run_id: hold.b.run_id || null, head_sha: hold.b.head_sha || null,
      held_row: hold.id, receipt, settled_by: by, ...(hold.b.relation ? { relation: hold.b.relation, refines: hold.b.relation === 'refines', via: hold.b.relation } : {}),
    }, kept);
    R.record(E, hold.id, entry('archived', { to: done.to }), { state: 'archived', archived_at: done.at });
    return { id: note.id, action, outcome: 'archived', receipt, to: done.to, history_moved: done.history_moved, replaced_also_archived: done.replaced_also_archived, held_row: hold.id };
  }
  const keys = isUns ? [] : reportKeys(note, hold);
  R.record(E, hold.id, entry(isUns ? 'still_unsupported' : 'released', { settled: keys }), { state: isUns ? 'still_unsupported' : 'released', settled_at: at });
  E.store.patchBody(note.id, (b) => {
    delete b.held;
    if (isUns) b.unsupported = { ...(b.unsupported || {}), state: 'still_unsupported', settled_at: at, receipt };
    else {
      b.reports_settled = [...new Set([...(b.reports_settled || []), ...keys])];
      b.releases = [...(b.releases || []), { held_row: hold.id, at, receipt, reason, by }].slice(-R.REVIEWS_KEEP);
    }
    return N.fitBody(b);
  });
  return { id: note.id, action, outcome: isUns ? 'still_unsupported' : 'released', receipt, settled: { keys, count: keys.length }, verified: false, held_row: hold.id };
}

module.exports = { applyIn };
