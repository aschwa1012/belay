'use strict';
// methods-memory-held-settle.cjs — memory.heldSettle: the operator's own settlement of a held note (`belay memory held settle`). The explicit operator
// only (a command of the human's, not a tool call and not the run's close stages, which run as the operator on the harness channel): the same test
// memory.notePromote uses. The archive review is the other authority that changes a held note, and it answers on cites; the operator answers on their
// own reason, which is recorded.
//   archive   the note moves to archive/<project> under its hold (kind and `of` as held); no cites are required, and the facts check is the
//             operator's to override. The archive records who settled it.
//   release   every report on the hold is settled (it no longer stands, warns or counts) and the hold ends, WITHOUT verifying the note. A queued
//             unsupported row is closed as still_unsupported.
//   reoffer   the undecided mark is cleared, so the next archive review is offered the hold again.
//   orchestrator   the hold stands and the live orchestrator of the project is asked to decide it (held-hand-over.cjs); a reason is optional.
// Each writes a receipt on the held row and returns the rows it changed (invariant 5).

const { err } = require('./errors.cjs');
const L = require('./memory-lifecycle.cjs');
const C = require('./lifecycle-common.cjs');
const HG = require('./held-guard.cjs');
const { loadNote, ACTIVE_STATES } = require('./memory-facts.cjs');
const { applyIn } = require('./held-apply.cjs');
const N = require('./methods-memory-notes.cjs');
const { validId } = require('./memory-rows.cjs');
const R = require('./memory-review-common.cjs');
const { isAwaiting } = require('./notes-held.cjs');

const ACTIONS = ['archive', 'release', 'reoffer', 'orchestrator'];

async function heldSettle(E, caller, args) {
  if (!HG.explicitOperator(caller)) throw err('E_ROLE', 'memory.heldSettle is the operator\'s own command (belay memory held settle): not a tool call, and not the run\'s close stages', { role: caller.role, channel: caller.channel || 'tool' });
  C.allowKeys(args || {}, ['id', 'action', 'reason', 'project', 'if_awaiting'], 'memory.heldSettle');
  if (args.if_awaiting !== undefined && typeof args.if_awaiting !== 'boolean') throw err('E_ARGS', 'memory.heldSettle if_awaiting must be true or false', { field: 'if_awaiting' });
  if (!validId(args.id)) throw err('E_ARGS', 'memory.heldSettle needs the id of a held note', { field: 'id' });
  if (!ACTIONS.includes(args.action)) throw err('E_ARGS', `memory.heldSettle action must be one of ${ACTIONS.join(', ')}`, { field: 'action' });
  const reason = args.action === 'orchestrator' && args.reason === undefined ? null : C.clean(L.checkText(args.reason, 'reason', 500, 'memory.heldSettle: ')).text;
  const rows = E.store.p("SELECT id, namespace, body FROM memory_entries WHERE type = 'held' AND written_by = 'harness' AND json_extract(body, '$.note_id') = ? AND json_extract(body, '$.state') IN ('held', 'queued') ORDER BY created_at DESC, rowid DESC").all(args.id);
  const mine = rows.filter((r) => !args.project || r.namespace === `held/${args.project}`);
  // A compare-and-set that finds no hold to compare is a failed precondition (the in-transaction read below answers the same way), not a missing note.
  if (!mine.length && args.if_awaiting === true) throw err('E_PRECONDITION', `note ${args.id} has no active hold${args.project ? ` in held/${args.project}` : ''}, so nothing was settled`, { id: args.id, awaiting: false, state: null });
  if (!mine.length) throw err('E_NOT_FOUND', `note ${args.id} has no active hold${args.project ? ` in held/${args.project}` : ''}`, { id: args.id });
  const held = { id: mine[0].id, namespace: mine[0].namespace, b: JSON.parse(mine[0].body) };
  const project = held.namespace.slice('held/'.length);
  const out = E.store.tx(() => {
    // The hold is read again INSIDE this transaction and the body of this call works from that read, not from the one before it: a settle that landed in between,
    // from this or another process, is seen. With `if_awaiting` (the panel's flag) the call is a compare-and-set: it is refused unless the hold is still active AND awaits
    // the operator. A re-offer clears `undecided` and leaves the hold active, so without the flag a second settle on the same note would still write.
    const cur = E.store.p('SELECT body FROM memory_entries WHERE id = ?').get(held.id);
    const fresh = cur ? JSON.parse(cur.body) : null;
    const state = fresh ? fresh.state : null;
    if (!fresh || !ACTIVE_STATES.includes(state)) {
      if (args.if_awaiting === true) throw err('E_PRECONDITION', `the hold on note ${args.id} is ${fresh ? state : 'gone'}, so nothing was settled`, { id: args.id, awaiting: false, state, held_row: held.id });
      throw err('E_NOT_FOUND', `note ${args.id} has no active hold`, { id: args.id, state, held_row: held.id });
    }
    if (args.if_awaiting === true && !isAwaiting(fresh)) {
      const u = fresh.undecided && typeof fresh.undecided === 'object' ? fresh.undecided : null;
      const now = fresh.rev == null ? 0 : fresh.rev;
      const why = !u ? 'not marked undecided' : Number.isInteger(u.rev) ? `undecided at revision ${u.rev}, but the hold is at revision ${now} now` : `undecided, but with no usable revision (${JSON.stringify(u.rev ?? null)}) to compare with revision ${now}`;
      throw err('E_PRECONDITION', `the hold on note ${args.id} does not await the operator (${why}), so nothing was settled`, { id: args.id, awaiting: false, state, rev: fresh.rev == null ? 0 : fresh.rev, undecided_rev: u ? (u.rev ?? null) : null, held_row: held.id });
    }
    const hold = { ...held, b: fresh };
    const at = Date.now();
    const receipt = `held-settle:${held.id}@${at.toString(36)}`;
    const note = loadNote(E, args.id);
    if (!note || note.namespace !== N.projectNs(project)) throw err('E_NOT_FOUND', `note ${args.id} is no longer a live note of project ${project}`, { id: args.id });
    if (args.action === 'reoffer') {
      if (!hold.b.undecided) throw err('E_PRECONDITION', `the hold on note ${args.id} is not marked undecided, so there is nothing to re-offer (it is offered at the next review already)`, { id: args.id, held_row: held.id });
      R.record(E, held.id, { receipt, at, by: 'operator', action: 'reoffer', outcome: 'reoffered', reason }, { undecided: null, ...(hold.b.handed_over ? { handed_over: null } : {}) }); // a hand-over still open ends here: the review decides
      return { id: args.id, action: 'reoffer', outcome: 'reoffered', receipt, held_row: held.id };
    }
    if (args.action === 'orchestrator') return require('./held-hand-over.cjs').handOverIn(E, { hold, project, noteId: args.id, reason, at, receipt });
    return applyIn(E, { hold, project, note, action: args.action, reason, by: 'operator', at, receipt });
  });
  E.noteWrite();
  return { ...out, held: C.rowOut(E, held.id), row: C.rowOut(E, args.id) };
}

module.exports = { heldSettle };
