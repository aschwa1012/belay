'use strict';
// held-undo.cjs — taking back the orchestrator's decision on a held note (`belay memory held undo <id>`), the operator's alone.
//
// A decision stores, on the hold row, what each row it touched had before: the namespace and the top-level body keys that changed, each with its old
// value and a hash of the new one. Undo puts exactly those back, and only when each still has the value the decision left, so a later change (a new
// report, a sighting moved again) is never overwritten: undo is then refused and names it. A key the decision did not touch keeps what it has now.
// The review log on the hold is not taken back: it keeps the decision and gains the undo.

const crypto = require('node:crypto');
const { err } = require('./errors.cjs');
const C = require('./lifecycle-common.cjs');
const HG = require('./held-guard.cjs');
const L = require('./memory-lifecycle.cjs');
const N = require('./methods-memory-notes.cjs');
const R = require('./memory-review-common.cjs');
const { loadNote, parse } = require('./memory-facts.cjs');
const { validId } = require('./memory-rows.cjs');

const LOG_KEYS = ['reviews', 'handed_over', 'decision']; // the hold's own record, never part of what undo puts back
const DECIDED_MAX = 20;
const hash = (v) => (v === undefined ? null : crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex'));

// The rows an archive or a release can change: the note, its hold, the note it is held against, and the notes it replaced (memory-archive.cjs carryReplaced).
function reach(E, note, hold) {
  const ids = new Set([note.id, hold.id]);
  for (let cur = note; cur && cur.supersedes && !ids.has(cur.supersedes); cur = loadNote(E, cur.supersedes)) ids.add(cur.supersedes);
  if (hold.b.of) ids.add(hold.b.of);
  return [...ids];
}

// Runs fn (synchronous, inside the caller's transaction) -> { result, undo }.
function captured(E, note, hold, fn) {
  const before = reach(E, note, hold).map((id) => loadNote(E, id)).filter(Boolean);
  const result = fn();
  const undo = [];
  for (const was of before) {
    const now = loadNote(E, was.id);
    const keys = {};
    for (const k of new Set([...Object.keys(was.b), ...Object.keys(now.b)])) {
      if (was.id === hold.id && LOG_KEYS.includes(k)) continue;
      if (hash(was.b[k]) !== hash(now.b[k])) keys[k] = { ...(was.b[k] === undefined ? {} : { was: was.b[k] }), now: hash(now.b[k]) };
    }
    const moved = was.namespace !== now.namespace;
    if (moved || Object.keys(keys).length) undo.push({ id: was.id, ...(moved ? { from: was.namespace, to: now.namespace } : {}), keys });
  }
  return { result, undo };
}

const DECIDED = "type = 'held' AND namespace LIKE 'held/%' AND written_by = 'harness' AND CASE WHEN json_valid(body) THEN json_extract(body, '$.decision.receipt') IS NOT NULL ELSE 0 END";

// { id, reason? } -> { id, outcome: 'undone', decision, ... }.
async function heldUndo(E, caller, args) {
  if (!HG.explicitOperator(caller)) throw err('E_ROLE', 'memory.heldUndo is the operator\'s own command (belay memory held undo)', { role: caller.role, channel: caller.channel || 'tool' });
  C.allowKeys(args, ['id', 'reason'], 'memory.heldUndo');
  if (!validId(args.id)) throw err('E_ARGS', 'memory.heldUndo needs the id of a note', { field: 'id' });
  const reason = args.reason === undefined ? null : C.clean(L.checkText(args.reason, 'reason', 500, 'memory.heldUndo: ')).text;
  const out = E.store.tx(() => {
    // The newest decision that stands (a note can be decided, reported again and decided again); an undone one only when none stands.
    const row = E.store.p(`SELECT id, namespace, body FROM memory_entries WHERE ${DECIDED} AND json_extract(body, '$.note_id') = ?
      ORDER BY json_extract(body, '$.decision.undone') IS NOT NULL, json_extract(body, '$.decision.at') DESC LIMIT 1`).get(args.id);
    if (!row) throw err('E_NOT_FOUND', `the orchestrator has decided no held note ${args.id}`, { id: args.id });
    const { decision } = parse(row.body);
    const live = N.projectNs(row.namespace.slice('held/'.length));
    if (decision.undone) throw err('E_PRECONDITION', `the decision on note ${args.id} was already undone`, { id: args.id, undone: decision.undone });
    // Every row is checked before any is written.
    const plan = decision.undo.map((u) => {
      const now = loadNote(E, u.id);
      const refuse = (what) => err('E_PRECONDITION', `the decision on note ${args.id} cannot be undone: ${what}; nothing was changed`, { id: args.id, row: u.id });
      if (!now) throw refuse(`${u.id} was deleted`);
      // The decided note must still be where the decision left it, moved or not. Another row that did not move may have been archived since: what it took is still given back.
      const at = u.to || (u.id === args.id ? live : null);
      if (at && now.namespace !== at) throw refuse(`${u.id} is in ${now.namespace} now, not where the decision put it`);
      const changed = Object.keys(u.keys).filter((k) => hash(now.b[k]) !== u.keys[k].now);
      if (changed.length) throw refuse(`${u.id} changed since (${changed.join(', ')})`);
      return { u, now };
    });
    for (const { u, now } of plan) {
      if (u.from) N.release(E, now, u.from.slice('project/'.length)); // a live note with the same text is E_EXISTS, as for a restore
      E.store.patchBody(u.id, (b) => { for (const [k, v] of Object.entries(u.keys)) { if ('was' in v) b[k] = v.was; else delete b[k]; } return b; });
    }
    const at = Date.now(), receipt = `held-undo:${row.id}@${at.toString(36)}`;
    const { undo, ...kept } = decision;
    R.record(E, row.id, { receipt, at, by: 'operator', action: 'undo', outcome: 'undone', of: decision.receipt, ...(reason ? { reason } : {}) }, { decision: { ...kept, undone: { at, receipt } } });
    return { id: args.id, action: 'undo', outcome: 'undone', decision: decision.decision, receipt, held_row: row.id };
  });
  E.noteWrite();
  return { ...out, held: C.rowOut(E, out.held_row), row: C.rowOut(E, args.id) };
}

// The orchestrator's decisions that stand, newest first, for `belay memory held` and the panel. A read.
function decided(store, projects = null) {
  let found;
  try { found = store.p(`SELECT id, namespace, body FROM memory_entries WHERE ${DECIDED} AND json_extract(body, '$.decision.undone') IS NULL ORDER BY json_extract(body, '$.decision.at') DESC`).all(); } catch { return []; }
  return found.filter((r) => !projects || projects.includes(r.namespace.slice('held/'.length))).slice(0, DECIDED_MAX).map((r) => {
    const { note_id, decision: d } = parse(r.body);
    const n = store.p('SELECT title FROM memory_entries WHERE id = ?').get(note_id);
    return { project: r.namespace.slice('held/'.length), note_id, title: n ? n.title : null, held_row: r.id, by: d.by, run_id: d.run_id, decision: d.decision, reason: d.reason, at: d.at, receipt: d.receipt };
  });
}

module.exports = { captured, heldUndo, decided };
