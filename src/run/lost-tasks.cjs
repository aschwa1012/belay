'use strict';
// lost-tasks.cjs — what a worker is told, when belay starts or resumes a turn of it after a break (resume after a pause or park, restart, a Codex
// resume turn), about the tasks it was working on and no longer holds. A task_assign, a spawn, a cancel or a take-over moves or ends a lease while
// the worker is paused, parked, stopped or between Codex turns; its session still believes it holds the task, and the resume line used to tell it
// to go on. The comparison is made against the store, which is the only record that sees every grant (the operator's `belay task assign`, another
// adapter, an adoption, an adapter restart): the tasks the worker has held a lease on are `task.list { leased_to }`, and each view carries its
// newest lease (`lease` while it is live, `last_lease` once it is released).
//
// A task the worker held a lease on is, now:
//   held      the newest lease is the worker's own and unreleased
//   lost      the task is cancelled, or its newest lease, live or released, is another holder's: named with what is true of it
//   unknown   the store could not be read for it: said as "could not read", never as held or lost
//   (none)    the newest lease is the worker's own and released (it handed the task back, or died and the relaunch says so): not named
// `w.worked` and `add` are only hints for a task the store cannot show (the caller knows a fact the next read may miss); nothing is recorded of leases.
// A loss is stated once per (task, newest lease): `stated(w)` is called when the text that carried it has reached the worker.

// The tasks a caller remembers the worker having: `w.taskId` is the latest.
function noteWorked(w) {
  if (!w.worked) w.worked = new Set();
  if (w.taskId) w.worked.add(w.taskId);
  return w.worked;
}

// A caller that moves a lease off a worker (the stand-down at reassign or cancel) records the fact it knows, so the task is named at the next relaunch even
// when its own read fails then: `info.why` is the reason in words ("given to w2", "cancelled: not needed"). The entry is dropped once a text has stated it.
function add(w, taskId, info = null) {
  noteWorked(w);
  if (!taskId) return w.worked;
  w.worked.add(taskId);
  if (info && info.why) { if (!w.lostForced) w.lostForced = new Map(); w.lostForced.set(taskId, { why: String(info.why) }); }
  return w.worked;
}

const labelOf = (l) => (l.holder_role === 'worker' ? l.holder : l.holder === l.holder_role ? `the ${l.holder_role}` : `${l.holder_role} ${l.holder}`);
const mine = (w, l) => !!l && l.holder === w.id && l.holder_role === 'worker';

// What is true of one task for this worker: { kind: 'held' } | { kind: 'lost', why, key } | { kind: 'none' }. `key` names the situation, so a later one is told again.
function judge(w, t) {
  const live = (t && t.lease) || null, last = t && t.last_lease; // the task view's `lease` is the unreleased one; a released one is `last_lease`
  // `leases_of_worker[].held` (task.list { leased_to }) is the core's own answer that one of the worker's leases is the task's current, unexpired one; a lease lost
  // to a reassign reads `released_at: null` like a live one, so that field is not used. A lease of the worker's that ran out unreleased is still its own (api.md).
  const ownCurrent = Array.isArray(t && t.leases_of_worker) ? t.leases_of_worker.some((l) => l.held === true) : false;
  if (ownCurrent || (live && mine(w, live))) return { kind: 'held' };
  const other = live || (last && !mine(w, last) ? last : null);
  if (t && t.state === 'cancelled') {
    const reason = t.results && t.results.cancelled && t.results.cancelled.reason;
    return { kind: 'lost', key: `${t.id}|cancelled`, why: `cancelled${reason ? `: ${reason}` : ''}${other ? `; it had been given to ${labelOf(other)}` : ''}` };
  }
  if (live) return { kind: 'lost', key: `${t.id}|${live.id}`, why: `its lease is now held by ${labelOf(live)}` };
  if (last && !mine(w, last)) return { kind: 'lost', key: `${t.id}|${last.id}`, why: `it was given to ${labelOf(last)} and is since ${t.state === 'done' ? 'done' : 'released'}` };
  return { kind: 'none' };
}

// The worker's tasks: what the store lists for it, then the ones only a caller remembered, each read by itself. A failed list falls back to those reads.
async function views(w, core) {
  const byId = new Map(), failed = new Set();
  if (core.task && typeof core.task.list === 'function') {
    try { for (const t of ((await core.task.list({ leased_to: w.id })) || {}).tasks || []) byId.set(t.id, t); } catch { /* each remembered task is read by itself below */ }
  }
  const hints = [...noteWorked(w)].filter((id) => !byId.has(id));
  const got = await Promise.all(hints.map((id) => Promise.resolve().then(() => core.task.get({ task_id: id })).then((t) => ({ id, t }), () => ({ id, failed: true }))));
  for (const g of got) { if (g.failed || !g.t) failed.add(g.id); else byId.set(g.id, g.t); }
  return { byId, failed };
}

// { lost: [{ task_id, why, key }], held: [id], unknown: [id], back: [id] (the ones it handed back itself), leases: Map id -> { lease_id, task } of the held ones } read from the store now.
async function compare(w, core) {
  const lost = [], held = [], unknown = [], back = [], leases = new Map();
  if (!core.task || typeof core.task.get !== 'function') return { lost, held, unknown, back, leases };
  const { byId, failed } = await views(w, core); // not narrowed to a run: the store refuses a worker id another run used, so the list is this worker's own history, adopted-across-runs losses included
  for (const [id, t] of byId) {
    const forced = w.lostForced && w.lostForced.get(id);
    const j = judge(w, t);
    if (j.kind === 'held') { held.push(id); leases.set(id, { lease_id: ((t.lease && mine(w, t.lease) ? t.lease : (t.leases_of_worker || []).find((l) => l.held === true)) || {}).id || null, task: t }); } else if (j.kind === 'lost') lost.push({ task_id: id, why: j.why, key: j.key });
    else if (forced) lost.push({ task_id: id, why: forced.why, key: `${id}|forced` });
    else if (t.last_lease && ['released', 'done'].includes(t.state)) back.push(id); // the worker's own lease, released, and no death (that leaves the task open)
  }
  for (const id of failed) {
    const forced = w.lostForced && w.lostForced.get(id);
    if (forced) lost.push({ task_id: id, why: forced.why, key: `${id}|forced` }); else unknown.push(id);
  }
  return { lost, held, unknown, back, leases };
}

// The first text's note. Facts only: which tasks are no longer the worker's and why, which could not be read, and which it still holds.
function note({ lost, held, unknown = [] }) {
  const parts = [];
  if (lost.length) {
    const one = lost.length === 1;
    const who = (x) => `${x.task_id} (${x.why})`;
    parts.push(`${one ? `Task ${who(lost[0])} is no longer yours.` : `These tasks are no longer yours: ${lost.map(who).join('; ')}.`} Do not continue ${one ? 'it' : 'them'}, work on ${one ? 'its' : 'their'} files, or hand ${one ? 'it' : 'them'} back with lease_release.`);
  }
  if (unknown.length) {
    const one = unknown.length === 1;
    parts.push(`belay could not read ${one ? 'the lease of' : 'the leases of'} ${unknown.join(', ')}, so it cannot say whether ${one ? 'it is' : 'they are'} still yours: check task_list before working on ${one ? 'it' : 'them'}.`);
  }
  if (held.length) parts.push(`You still hold ${held.join(', ')}; that work is yours.`);
  else if (lost.length && !unknown.length) parts.push('You hold no task now.');
  return parts.length && (lost.length || unknown.length) ? `\n\nbelay: ${parts.join(' ')}` : '';
}

// Called by the relaunch path before any text is built: `w.taskId` follows the lease (never a lost or unreadable task), `w.lostNote` is the note ('' when
// nothing is new to say). `told`: a task whose loss the caller's own note already states (a lease released by the worker's death). `confirmed`: the task this
// same call has just found the worker's own lease on (heldTask, ensureHold): an unreadable read does not move the record off it. Returns the comparison.
// A loss already stated (`stated`) is not said again; `w.lostPending` holds what this text carries.
async function apply(w, core, told = null, confirmed = null) {
  const c = await compare(w, core);
  const said = w.lostSaid || new Set();
  const fresh = c.lost.filter((x) => x.task_id !== told && !said.has(x.key));
  w.lostTasks = c.lost; // the task a resume answer reports on when the record no longer points at it
  w.lostPending = c.lost.filter((x) => !said.has(x.key));
  w.lostNote = note({ lost: fresh, held: c.held, unknown: c.unknown });
  w.lostUnknown = c.unknown.length > 0; // "you hold no task" is said only when nothing is unknown
  if (w.taskId && (c.lost.some((x) => x.task_id === w.taskId) || (c.unknown.includes(w.taskId) && w.taskId !== confirmed))) w.taskId = c.held[c.held.length - 1] || null;
  w.handedBack = !c.held.length && !c.unknown.length && c.back.includes(w.taskId) ? w.taskId : null; // its latest task is handed back and it holds no other: a resume has nothing for it to continue (pause.cjs)
  return c;
}

// The text that stated the losses has reached the worker (the process is ready and has it): they are not stated again. Never called on a failure path.
// `pending`: the set the launch carried, captured when it started (a later apply may have replaced `w.lostPending`).
function stated(w, pending = w.lostPending) {
  if (!w.lostSaid) w.lostSaid = new Set();
  for (const x of pending || []) { w.lostSaid.add(x.key); if (w.lostForced) w.lostForced.delete(x.task_id); }
  if (pending === w.lostPending) w.lostPending = [];
}

// A worker that was told of a loss and holds nothing now: it is never told to continue a task.
const toldAndHoldsNothing = (w) => !w.taskId && !!w.lostSaid && w.lostSaid.size > 0;

module.exports = { add, noteWorked, compare, judge, note, apply, stated, toldAndHoldsNothing };
