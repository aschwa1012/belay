'use strict';
// held-hand-over.cjs — a held note the operator hands to the orchestrator to decide (`belay memory held settle <id> --orchestrator`).
//   handOverIn        writes `handed_over` on the hold: the run, its present life, and the revision the operator saw. Called by memory.heldSettle, so
//                     only the explicit operator reaches it. With no live orchestrator in the project it is refused and nothing is written.
//   heldHandedOver    a read: the notes handed to the caller's run and still open, with their reports. The text is data (`data_notice`).
//   heldDecide        the orchestrator's decision, keep or drop with a reason. It takes effect at once through the operator's own release and archive
//                     (held-apply.cjs), and records who decided, why, and what undo needs (held-undo.cjs).
// belay, not the prompt, decides what may be decided: the hold must carry a hand-over to this run, in this life, at this revision.

const { err } = require('./errors.cjs');
const C = require('./lifecycle-common.cjs');
const L = require('./memory-lifecycle.cjs');
const HG = require('./held-guard.cjs');
const M = require('./methods-memory.cjs');
const N = require('./methods-memory-notes.cjs');
const R = require('./memory-review-common.cjs');
const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const { loadNote, activeHoldOf, parse } = require('./memory-facts.cjs');
const { validId, FRAME } = require('./memory-rows.cjs');

const ACTION_OF = { keep: 'release', drop: 'archive' };

// The run's present life: when it began, and the epoch at which an attach revived it after its adapter was gone. A later orchestrator under the same
// run id has another life, so it neither inherits a hand-over nor is woken for one.
function lifeOf(E, runId) {
  const revived = E.store.p('SELECT MAX(revived_epoch) AS e FROM run WHERE id = ?').get(runId);
  return `${require('./merge-checks-log.cjs').lifeStart(E, runId)}:${(revived && revived.e) || 0}`;
}
const isLive = (run) => !!run && run.ended_at == null && pidAlive(run.adapter_pid);

// The newest live run of the project whose orchestrator has the notes tools, or null.
function liveRunOf(E, project) {
  return rows.currentAll(E.store, 'run').filter((r) => r.project === project && isLive(r) && N.notesLevers(E, { run_id: r.id })).sort((a, b) => b.seq - a.seq)[0] || null;
}

// Whether a hold's hand-over can still be decided: { run_id, at, open, why? }, or null when the hold was never handed over (or was undone).
function stateOf(E, b) {
  const h = b.handed_over;
  if (!h || typeof h !== 'object') return null;
  const out = (why) => ({ run_id: h.run_id, at: h.at, open: !why, ...(why ? { why } : {}) });
  if ((Number(b.rev) || 0) !== h.rev) return out('a new report changed the hold after it was handed over');
  const run = rows.current(E.store, 'run', h.run_id);
  return isLive(run) && lifeOf(E, h.run_id) === h.life ? out(null) : out(`run ${h.run_id} ended without deciding it`);
}

// Inside memory.heldSettle's transaction. `hold`: { id, b } as read there.
function handOverIn(E, { hold, project, noteId, reason, at, receipt }) {
  if (hold.b.kind === 'unsupported') throw err('E_PRECONDITION', `note ${noteId} is queued as unsupported: no report calls it wrong, so there is nothing to decide`, { id: noteId });
  const now = stateOf(E, hold.b);
  if (now && now.open) throw err('E_EXISTS', `note ${noteId} is already with the orchestrator of run ${now.run_id}`, { id: noteId, run_id: now.run_id });
  const run = liveRunOf(E, project);
  if (!run) throw err('E_PRECONDITION', `no orchestrator with notes on is running for project ${project}, so note ${noteId} was not handed over; it stays held`, { id: noteId, project, orchestrator: false });
  R.record(E, hold.id, { receipt, at, by: 'operator', action: 'orchestrator', outcome: 'handed_over', run_id: run.id, ...(reason ? { reason } : {}) },
    { handed_over: { run_id: run.id, life: lifeOf(E, run.id), rev: Number(hold.b.rev) || 0, at, receipt } });
  return { id: noteId, action: 'orchestrator', outcome: 'handed_over', receipt, run_id: run.id, run_paused: run.paused_at != null, held_row: hold.id };
}

// The hold of `noteId` when the caller's run may decide it now; otherwise the refusal says why.
function openFor(E, caller, project, noteId) {
  const refuse = (why) => err('E_PRECONDITION', `note ${noteId} cannot be decided: ${why}; nothing was changed`, { id: noteId });
  const hold = activeHoldOf(E, project, noteId);
  if (!hold) throw refuse('it is not held now (the user or the archive review may have settled it)');
  const st = stateOf(E, hold.b);
  if (!st || st.run_id !== caller.run_id) throw refuse('the user did not hand it to you');
  if (!st.open) throw refuse(st.why);
  return hold;
}

function factsOf(note, hold) {
  const { kind, when, basis, evidence, applies_to } = note.b;
  return {
    note_id: note.id, title: note.title, when, kind, basis, evidence, applies_to, status: note.status || 'unverified', written_by: note.written_by, run_id: note.run_id,
    held: { kind: hold.b.kind, against: hold.b.of || null, reason: hold.b.reason || null, review_undecided: hold.b.undecided ? hold.b.undecided.reason : null },
    reports: (hold.b.reports || []).map((r) => ({ by: r.by, why: r.why, replaced_by: r.replaced_by || null, at: r.at })),
  };
}

function runProject(E, caller, method) {
  const project = M.projectOf(E, caller);
  if (!project) throw err('E_ARGS', `${method}: this run has no project, so no note can be handed to it`, { field: 'project' });
  return project;
}

// { note_id? } -> { data_notice, held_notes }. Without an id: the open hand-overs, oldest first, as ids and titles. With one: that note whole.
async function heldHandedOver(E, caller, args) {
  C.allowKeys(args, ['note_id'], 'memory.heldHandedOver');
  if (args.note_id !== undefined) {
    if (!validId(args.note_id)) throw err('E_ARGS', 'memory.heldHandedOver note_id must be the id of a note', { field: 'note_id' });
    const hold = openFor(E, caller, runProject(E, caller, 'memory.heldHandedOver'), args.note_id);
    return { data_notice: FRAME.result, held_notes: [factsOf(loadNote(E, args.note_id), hold)] };
  }
  const project = M.projectOf(E, caller);
  if (!project) return { held_notes: [] };
  const found = E.store.p(`SELECT body FROM memory_entries WHERE namespace = ? AND type = 'held' AND written_by = 'harness'
    AND CASE WHEN json_valid(body) THEN json_extract(body, '$.handed_over.run_id') = ? AND json_extract(body, '$.state') IN ('held', 'queued') ELSE 0 END
    ORDER BY json_extract(body, '$.handed_over.at'), id`).all(`held/${project}`, caller.run_id);
  const out = [];
  for (const b of found.map((r) => parse(r.body))) {
    const note = loadNote(E, b.note_id);
    if (note && note.namespace === N.projectNs(project) && stateOf(E, b).open) out.push({ note_id: note.id, title: note.title, receipt: b.handed_over.receipt });
  }
  return { ...(out.length ? { data_notice: FRAME.result } : {}), held_notes: out };
}

// { note_id, decision: keep | drop, reason } -> what changed.
async function heldDecide(E, caller, args) {
  if (caller.channel === 'harness') throw err('E_ROLE', 'memory.heldDecide is the orchestrator\'s own tool call', { role: caller.role, channel: caller.channel });
  C.allowKeys(args, ['note_id', 'decision', 'reason'], 'memory.heldDecide');
  if (!validId(args.note_id)) throw err('E_ARGS', 'memory.heldDecide needs note_id, the id of a note the user handed over', { field: 'note_id' });
  if (!Object.prototype.hasOwnProperty.call(ACTION_OF, args.decision)) throw err('E_ARGS', 'memory.heldDecide decision must be keep or drop', { field: 'decision' });
  const reason = C.clean(L.checkText(args.reason, 'reason', 500, 'memory.heldDecide: ')).text;
  const project = runProject(E, caller, 'memory.heldDecide');
  const out = C.openTx(E, caller, 'memory.heldDecide', () => {
    const hold = openFor(E, caller, project, args.note_id);
    const note = loadNote(E, args.note_id);
    if (!note || note.namespace !== N.projectNs(project)) throw err('E_NOT_FOUND', `note ${args.note_id} is no longer a live note of project ${project}`, { id: args.note_id });
    const at = Date.now(), receipt = `held-decide:${hold.id}@${at.toString(36)}`;
    const { result, undo } = require('./held-undo.cjs').captured(E, note, hold, () => HG.grant('handed_over', note.id, () => require('./held-apply.cjs').applyIn(E, {
      hold, project, note, action: ACTION_OF[args.decision], reason, by: 'orchestrator', run_id: caller.run_id, at, receipt,
    })));
    E.store.patchBody(hold.id, (b) => { b.handed_over = null; b.decision = { by: 'orchestrator', run_id: caller.run_id, decision: args.decision, reason, at, receipt, undo }; return b; });
    return { note_id: note.id, decision: args.decision, outcome: result.outcome, reason, receipt, held_row: hold.id };
  });
  E.noteWrite();
  return { ...out, undo: `the user can undo it: belay memory held undo ${out.note_id}` };
}

module.exports = { handOverIn, stateOf, heldHandedOver, heldDecide };
