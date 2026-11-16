'use strict';
// stall-wake.cjs — open work that nobody is assigned and no policy step will take (ADR 0074 amendment 3). Under a plan a hand-back is
// routine and wakes nobody (release-eval.cjs enrichWakes consumes its turn end), so an orchestrator that ended its turn to wait for a wake
// was never told the worker it meant to give the next task to was free, and the idle close then ended the run with that task open. Two wakes:
//   - after a hand-back the plan took (`seen.absorbed`), once its evaluation has landed: the open tasks whose dependencies are done and
//     that no policy step names, due or in flight, or halts (its exception wake has already gone). Sent on every such hand-back that leaves
//     some (`poll`): a queue drained by fewer workers than tasks is told after each one, and the hand-backs bound it;
//   - at the headless idle close of a planned run, before the run closes: every open task of the run, ready or not (`atClose`). Sent again
//     only when a task row of the run has moved since the last one, so an unchanged state cannot loop. Its write is a pending write: it holds
//     the close until the orchestrator has read it, bounded by the same expiry as every wake. A close with open tasks left after it is
//     recorded (`record().closed_open`).
//   - after a threshold with nothing moving (`timed`, stall-quiet.cjs): a run not done whose workers are all between turns, with no evaluation or
//     merge running and no step due, that still owes something (open or handed-back tasks nobody is assigned, done work its plan merges that is not merged
//     with no step or fix round at work on it, a step held on E_NOT_NOW). Once per stall: again only after the run's rows moved and it stalled again. The
//     A task of the run halted by an exception still unanswered (stall-quiet.cjs haltedOf) is named beside, or alone when nothing else is owed: its exception's wake has gone and, once the
//     task is done, only a plan amend lifts the halt. The hand-back wake above still leaves halted work out.
//     clock is injected (`now`); the threshold is idle-remind's 120 s, BELAY_STALL_WAKE_MS in test mode. The close names done-unmerged work as it names open tasks.
//   - reminders (stall-remind.cjs): while the state stays unchanged, again at 4, 8 and 16 minutes of quiet and every 30 minutes after, each with its own id.
// The time wake's id is made of the stalled rows themselves (a digest of the fingerprint in its worker id), so the same unchanged stall has the same id whoever
// computes it and after any restart, and a stall after any row moved has another: no counter of the process is in it.
// The wake's seq is the run's highest task row seq, a store fact, so a restarted interactive publisher does not reuse a delivered id.
// Facts only: task ids, a worker id, counts. Never an instruction and never a step: what to do with open work is the orchestrator's.

const PW = require('./policy-wakes.cjs');
const { untaken, mine, openOf, ready } = require('./policy-carried.cjs');
const SQ = require('./stall-quiet.cjs');
const RM = require('./stall-remind.cjs');

const IDS = 8; // task ids named in one wake; the rest are counted
const plural = (n) => `${n} open task${n === 1 ? '' : 's'}`;
const names = (ids, k) => `${ids.slice(0, k).join(', ')}${ids.length > k ? `, and ${ids.length - k} more` : ''}`;
// The text with as many ids as fit the wake cap (fewer named, the rest counted), then cut as every wake is.
function fit(build, ids) {
  let k = Math.min(IDS, ids.length), text = build(names(ids, k));
  while (k > 1 && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX) text = build(names(ids, --k));
  return require('./review-wake.cjs').cut(text, PW.WAKE_TEXT_MAX);
}

// A text over the cap, cut back to the last segment that fits whole: an id is never cut in the middle.
function wholeCut(text) {
  const cap = PW.WAKE_TEXT_MAX;
  if (Buffer.byteLength(text) <= cap) return text;
  const parts = text.replace(/\.$/, '').split('; ');
  let n = parts.length;
  while (n > 1 && Buffer.byteLength(`${parts.slice(0, n).join('; ')}; and ${parts.length - n} more`) > cap) n -= 1; // whole parts only, the rest counted
  const out = `${parts.slice(0, n).join('; ')}; and ${parts.length - n} more`;
  return Buffer.byteLength(out) <= cap ? out : require('./review-wake.cjs').cut(text, cap);
}
const maxSeq = (tasks, runId) => mine(tasks, runId).reduce((m, t) => Math.max(m, Number(t.seq) || 0), 0);
const stateOf = (tasks, runId) => mine(tasks, runId).map((t) => `${t.id}:${t.seq}`).sort().join(',');
const isPlanned = (tasks, runId) => { const byId = new Map(tasks.map((t) => [t.id, t])); return mine(tasks, runId).some((t) => PW.policyOf(t, byId)); };

// `planned()`: whether the store shows a plan for the run (planned.cjs), for an idle close with no policy snapshot.
function createStallWatcher({ core, runId, planned = () => false, now = Date.now, dataDir = null, activity = null, pidAlive = null, reminders = true }) {
  const armed = []; // hand-backs the plan took, not yet settled: { worker_id, task_ids }
  let closeState = null; // the run's task rows (id:seq) when the last close wake was written
  const rec = { raised: [], closed_open: null };
  const tm = { fp: null, since: null, fired: null, idx: -1, paused: 0, moved: 0 }; // the time check: the rows last seen, since when this process saw the run quiet on them, the rows a wake went for, the last schedule slot sent for them, when a pause was last seen, when this process saw the rows move (a move by a waiting step row alone writes no time the span counts)
  const wake = (ids, text, via, tasks) => {
    rec.raised.push({ via, task_ids: ids });
    return { event: 'stalled', worker_id: `${via === 'close' ? 'stall-close' : 'stall'}:${runId}`, turn: 0, seq: maxSeq(tasks, runId), task_ids: ids, text, established_by: via === 'close' ? 'task.list at the idle close' : 'task.list and policy.list after a hand-back the plan took' };
  };

  // -> [] or [the wake]. `seen`: the release-eval map (absorbed hand-backs, and `pending`, the evaluations still out). `snap`: the policy
  // watcher's snapshot of this poll (null when off, `failed` when its read failed: nothing is decided, the hand-back stays armed).
  function poll(seen, snap, workers) {
    return handBack(seen, snap).concat(timed(seen, snap, workers));
  }
  function handBack(seen, snap) {
    if (seen && Array.isArray(seen.absorbed) && seen.absorbed.length) armed.push(...seen.absorbed.splice(0));
    if (!armed.length || !snap || snap.failed || snap.readFailed || !Array.isArray(snap.tasks)) return [];
    const pending = (seen && seen.pending) || new Map();
    if (armed.some((a) => a.task_ids.some((id) => pending.has(id)))) return []; // an evaluation still out: the plan's next step is not known yet
    const last = armed[armed.length - 1];
    armed.length = 0;
    const ids = untaken(snap);
    if (!ids.length) return [];
    if (SQ.usable(snap)) tm.fired = SQ.fingerprint(snap); // this wake is the stall's one: the time check does not repeat it
    return [wake(ids, fit((l) => `belay: worker ${last.worker_id} handed back ${last.task_ids.join(', ')} and the plan took the hand-back; ${plural(ids.length)} nobody is assigned, no policy step due: ${l}.`, ids), 'hand-back', snap.tasks)];
  }

  // The time-based check: -> [] or [the wake]. `workers`: the poll's worker rows (without them nothing is known to be idle).
  function timed(seen, snap, workers) {
    if (!SQ.usable(snap) || !Array.isArray(workers)) return [];
    const fp = SQ.fingerprint(snap);
    if (fp !== tm.fp) { if (tm.fp !== null) tm.moved = now(); tm.fp = fp; tm.since = null; tm.idx = -1; if (tm.fired !== null && tm.fired !== fp) tm.fired = null; } // the run moved
    if (snap.run && snap.run.paused_at != null) tm.paused = now(); // a resume restarts the reminders' span (a pause writes no task row)
    const none = { open: [], handed: [], unmerged: [], waiting: [], paused: [], due: [], onPause: [], unknown: [] };
    const t = now();
    let act = null; // the owner's recorded checks: read once a poll, and only when an evaluation older than its start grace asks (stall-moving.cjs)
    const ctx = { now: t, ...(pidAlive ? { pidAlive } : {}), activity: () => act || (act = activity ? activity() : dataDir ? require('../core/activity.cjs').read(dataDir, t).items : []) };
    const owed = SQ.stallOf(snap, workers, seen, ctx), halts = SQ.haltedOf(snap, workers, seen, ctx); // a halted task hides from stallOf (its wake has gone): the time wake names it beside
    if (!owed && !halts.length) { tm.since = null; return []; }
    const st = { ...none, ...(owed || {}) };
    if (tm.since === null) tm.since = t;
    // The reminder slot from store facts and the clock (stall-remind.cjs); the first wake stays on this process's own sight of the quiet (tm.since), so a restart only delays it.
    const q = RM.quietSince(snap), span = q === null ? null : t - Math.max(q, tm.paused, tm.moved), slot = span === null ? -1 : RM.indexOf(span);
    const remind = reminders && SQ.thresholdMs() === SQ.STALL_WAKE_MS && tm.fired !== null && slot >= 1 && slot > tm.idx; // only after a wake of this stall (the time wake or a hand-back's) has gone
    if (!remind && (tm.fired !== null || t - tm.since < SQ.thresholdMs())) return [];
    tm.fired = fp; tm.idx = remind ? slot : Math.max(tm.idx, 0);
    const more = st.due.concat(st.onPause, st.unknown).map((x) => x.id).filter(Boolean);
    const waitIds = st.waiting.concat(st.paused).map((w) => w.split(' ')[1]).filter(Boolean); // a held step names its task: ids come from the step rows
    const ids = st.open.concat(st.handed, st.unmerged, more, waitIds, halts.map((h) => h.task)).filter((id, i, a) => a.indexOf(id) === i);
    const secs = Math.round((t - tm.since) / 1000), lead = remind ? RM.head(span) : `belay: stalled ${secs}s`;
    const stale = workers.some((w) => w.run_id === runId && require('./wake.cjs').isMidTurn(w)); // mid-turn on a stream gone quiet
    const build = (k, short = false) => {
      const seg = [];
      if (st.open.length || st.handed.length) seg.push(`${st.open.length + st.handed.length} open or handed back, nobody assigned (waits on you): ${names(st.open.concat(st.handed), k)}`);
      if (st.unmerged.length) seg.push(`${st.unmerged.length} done, not merged, no step or fix round at work (waits on you): ${names(st.unmerged, k)}`);
      if (st.paused.length) seg.push(`step held on E_NOT_NOW, waits on the pause: ${st.paused.slice(0, k).join(', ')}`);
      if (st.waiting.length) seg.push(`step held on E_NOT_NOW (waits on belay): ${st.waiting.slice(0, k).map((w) => (short ? w.replace(/, tree of \S+\)/, ')') : w)).join(', ')}`);
      if (st.waiting.some((w) => / \(tree_\w+/.test(w))) seg.unshift(seg.pop()); // a wait on a tree names its holder: first, so the wake's cap cuts the open tasks and not it
      const list = (xs) => `${xs.slice(0, k).map((x) => x.text).join(', ')}${xs.length > k ? `, and ${xs.length - k} more` : ''}`;
      if (st.due.length) seg.push(`${st.due.length} step due, not taken (waits on belay): ${list(st.due)}`);
      if (st.onPause.length) seg.unshift(`waits on the pause: ${list(st.onPause)}`); // first: the cap cuts the open tasks, not what is held on a person's pause
      if (st.unknown.length) seg.push(`cause unknown: ${list(st.unknown)}`);
      if (halts.length) { const hs = halts.slice(0, k).map((h) => `${h.task} (${h.kind}${h.on ? ` on ${h.on}` : ''}${h.state === 'done' ? ', done' : ''})`); seg.unshift(`halted, unanswered (waits on you): ${hs.join(', ')}${halts.length > k ? `, and ${halts.length - k} more` : ''}${short ? '' : `; ${SQ.liftWords(halts)}`}`); }
      return `${lead}, ${stale ? 'no worker with a fresh stream' : 'no worker mid-turn'}${st.due.length ? '' : ', no step due'}; ${seg.join('; ')}.`;
    };
    let k = IDS, text = build(k);
    while (k > 1 && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX) text = build(--k); // fewer ids named, the rest counted
    for (let s = IDS; Buffer.byteLength(text) > PW.WAKE_TEXT_MAX && s > 0; s--) text = build(s, true); // then without the tree names and the lift words
    if (Buffer.byteLength(text) > PW.WAKE_TEXT_MAX && wholeCut(text).split('; ').length <= 2) { // the cut keeps no task at all: counts by kind and whole ids, no explanation
      const kinds = [[st.open.length + st.handed.length, 'open or handed back'], [st.unmerged.length, 'done, not merged'], [st.waiting.length + st.paused.length, 'held steps'], [st.due.length, 'due steps'], [st.onPause.length, 'on a pause'], [st.unknown.length, 'cause unknown'], [halts.length, 'halted']].filter((x) => x[0]).map((x) => `${x[0]} ${x[1]}`).join(', ');
      for (let n = ids.length; n >= 0; n--) { text = `${lead}; ${kinds}: ${names(ids, n)}.`; if (n === 0 || Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX) break; }
    }
    rec.raised.push({ via: 'time', task_ids: ids });
    return [{ event: 'stalled', worker_id: `stall-time:${runId}:${require('node:crypto').createHash('sha1').update(fp).digest('hex').slice(0, 16)}${remind ? `:r${slot}` : ''}`, turn: 0, seq: SQ.maxSeq(snap), task_ids: ids, text: wholeCut(text), established_by: 'task.list, policy.list, integration.list and worker.list: nothing moving past the threshold' }];
  }

  // At the idle close, with nothing else holding it: -> the wake to write instead of closing, or null to close. `snap` as for poll; without a
  // usable one, and with a plan in the store, the run's tasks are read. A run with no plan is not checked. A failed read says nothing and the
  // close goes ahead, as the pre-close notice does.
  async function atClose(snap) {
    let tasks = snap && !snap.failed && Array.isArray(snap.tasks) ? snap.tasks : null;
    if (!tasks) {
      if (!planned()) return null;
      try { tasks = ((await core.task.list({})) || {}).tasks || []; } catch { rec.closed_open = null; rec.close_read_failed = true; return null; }
    }
    if (!planned() && !isPlanned(tasks, runId)) return null;
    const open = openOf(tasks, runId);
    const ids = open.map((t) => t.id).sort();
    const un = SQ.usable(snap) ? SQ.unmergedOf(snap) : []; // done work its plan merges, not merged, nothing at work on it: only from a whole snapshot, which carries the steps and integrations
    if (!ids.length && !un.length) { rec.closed_open = null; return null; }
    const now = stateOf(tasks, runId);
    if (now !== closeState) {
      closeState = now;
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const readyIds = ids.filter((id) => ready(byId.get(id), byId)), waiting = ids.length - readyIds.length;
      const shown = waiting ? readyIds.concat(ids.filter((id) => !readyIds.includes(id))) : ids; // the ready ones first: those are the ones to start
      const note = waiting ? ` (${readyIds.length ? `${readyIds.length} ready: ${names(readyIds, 4)}; ` : ''}${waiting} waiting on dependencies)` : '';
      const tail = un.length ? ` ${un.length} done, not merged, no step or fix round at work: ${names(un, 3)}.` : '';
      const all = ids.concat(un);
      return wake(all, fit((l) => `belay: stalled: ${ids.length ? `${plural(ids.length)}, nobody assigned${note}: ${l}.` : ''}${tail} The run closes when you next end a turn with no worker mid-turn, and ${ids.length ? 'they stay open' : 'it stays unmerged'}.`, shown.length ? shown : un), 'close', tasks);
    }
    rec.closed_open = ids.concat(un); // told, and the orchestrator ended its turn with nothing changed: the close goes ahead, and the receipt says so
    return null;
  }

  return { poll, atClose, record: () => ({ raised: rec.raised.slice(), closed_open: rec.closed_open, ...(rec.close_read_failed ? { close_read_failed: true } : {}) }) };
}

// The run's one watcher, kept on its state, so the poll and the idle close share what each has named.
const of = (state, ctx) => state.stallWatch || (state.stallWatch = createStallWatcher(ctx));

module.exports = { createStallWatcher, untaken, of, IDS };
