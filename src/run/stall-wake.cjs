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
//   - reminders (stall-remind.cjs): while the state stays unchanged, again at 4, 8, 16, 32 and 64 minutes of quiet and every hour after, each with its own id;
//     none while all it waits on is a worker the operator paused.
// The time wake's id is made of the stalled rows themselves (a digest of the fingerprint and of the turns the task holders have ended, in its worker id), so the same unchanged stall has the same id whoever
// computes it and after any restart, and a stall after any row moved has another: no counter of the process is in it.
// The wake's seq is the run's highest task row seq, a store fact, so a restarted interactive publisher does not reuse a delivered id.
// Facts only: task ids, a worker id, counts. Never an instruction and never a step: what to do with open work is the orchestrator's.

const PW = require('./policy-wakes.cjs');
const { untaken, mine, openOf, ready } = require('./policy-carried.cjs');
const SQ = require('./stall-quiet.cjs');
const RM = require('./stall-remind.cjs');
const ST = require('./stall-text.cjs');

const { IDS, names } = ST;
const plural = (n) => `${n} open task${n === 1 ? '' : 's'}`;
// The text with as many ids as fit the wake cap (fewer named, the rest counted), then cut as every wake is.
function fit(build, ids) {
  let k = Math.min(IDS, ids.length), text = build(names(ids, k));
  while (k > 1 && Buffer.byteLength(text) > PW.WAKE_TEXT_MAX) text = build(names(ids, --k));
  return require('./review-wake.cjs').cut(text, PW.WAKE_TEXT_MAX);
}

// The close's text: `build(list, j)` names `j` of the not-landed ids in its tail. The open-task list gives up ids first, then the tail's, then the tail names none and only counts,
// so the closing sentence (the run closes when you next end a turn) is never what the cap cuts while some tier holds it whole.
function fitClose(build, ids, tailIds) {
  const cap = PW.WAKE_TEXT_MAX;
  for (let j = tailIds; j >= 0; j--) {
    let k = Math.min(IDS, ids.length), text = build(names(ids, k), j);
    while (k > 1 && Buffer.byteLength(text) > cap) text = build(names(ids, --k), j);
    if (Buffer.byteLength(text) <= cap) return text;
  }
  const bare = build(null, 0); // last tier: counts only, no ids and no note: the wake's task_ids and task_list still name them
  return require('./review-wake.cjs').cut(bare, cap);
}

const maxSeq = (tasks, runId) => mine(tasks, runId).reduce((m, t) => Math.max(m, Number(t.seq) || 0), 0);
const stateOf = (tasks, runId) => mine(tasks, runId).map((t) => `${t.id}:${t.seq}`).sort().join(',');
const isPlanned = (tasks, runId) => { const byId = new Map(tasks.map((t) => [t.id, t])); return mine(tasks, runId).some((t) => PW.policyOf(t, byId)); };

// `planned()`: whether the store shows a plan for the run (planned.cjs), for an idle close with no policy snapshot.
function createStallWatcher({ core, runId, planned = () => false, now = Date.now, dataDir = null, activity = null, pidAlive = null, reminders = true, awake = null }) {
  // `awake`: this process's awake clock (awake-clock.cjs), made by `of` for the two places that run the watcher for a real run and ticked by a 1 s timer of its own,
  // never by a pass. The run manager's own lives in the MCP adapter, a different process: the same module, its own instance. Absent (a direct call), every age is wall time, as before.
  const age = (from, t) => (awake ? awake.awakeMs(from, t) : t - from);
  const armed = []; // hand-backs the plan took, not yet settled: { worker_id, task_ids }
  let closeState = null; // the run's task rows (id:seq) when the last close wake was written
  const rec = { raised: [], closed_open: null };
  const tm = { fp: null, turns: null, since: null, fired: null, idx: -1, paused: 0, held: false, moved: 0 }; // the time check: the rows last seen, the turns ended by then, since when this process saw the run quiet on them, the rows a wake went for, the last schedule slot sent for them, when a pause was last seen, whether an operator's pause was all the run waited on, when this process saw the rows move (a move by a waiting step row alone writes no time the span counts)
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
    const say = (some) => fit((l) => `belay: worker ${last.worker_id} handed back ${last.task_ids.join(', ')} and the plan took the hand-back; ${plural(some.length)} nobody is assigned, no policy step due: ${l}.`, some);
    const w = wake(ids, say(ids), 'hand-back', snap.tasks);
    saying.set(w, say);
    return [w];
  }
  // A hand-back wake is decided on rows read before it leaves, the tasks first and the steps after: a step that assigns a task and ends between the two reads leaves the task
  // open in the first and its step over in the second, so the task reads as free. Before the wake goes, each task it names is read again; one now assigned (or no longer open)
  // is dropped, and when none is left nothing is sent. A task that cannot be read again stays named: a wake that may be a moment late-false is better than a stall nobody hears.
  const saying = new WeakMap(); // a hand-back wake -> how it says a shorter list of tasks
  async function settle(wakes) {
    const out = [];
    for (const w of wakes) {
      const say = saying.get(w);
      if (!say || !core || !core.task || typeof core.task.get !== 'function') { out.push(w); continue; }
      const keep = [];
      for (const id of w.task_ids) {
        let t = null;
        try { t = await core.task.get({ task_id: id }); } catch { t = null; }
        if (!t || (t.state === 'open' && !(t.lease && !t.lease.released_at && !t.lease.expired))) keep.push(id);
      }
      if (keep.length === w.task_ids.length) { out.push(w); continue; }
      const entry = rec.raised.find((r) => r.task_ids === w.task_ids);
      if (!keep.length) { if (entry) rec.raised.splice(rec.raised.indexOf(entry), 1); continue; }
      if (entry) entry.task_ids = keep;
      out.push({ ...w, task_ids: keep, text: say(keep) });
    }
    return out;
  }
  // The time wake's last words, what has landed since the last done wake (stall-landed.cjs), need a read of the ledger, made only when such a wake goes.
  const composed = new WeakMap(); // a time wake -> what its text was composed of
  const withLanded = async (w, snap) => {
    if (!composed.has(w)) return w;
    try { return { ...w, text: await require('./stall-landed.cjs').withLanded(w.text, composed.get(w), { core, runId, snap }) }; } catch { return w; } // the wake goes whatever happens to its last words
  };
  const pollSettled = async (seen, snap, workers) => Promise.all((await settle(poll(seen, snap, workers))).map((w) => withLanded(w, snap)));

  // The time-based check: -> [] or [the wake]. `workers`: the poll's worker rows (without them nothing is known to be idle).
  function timed(seen, snap, workers) {
    if (!SQ.usable(snap) || !Array.isArray(workers)) return [];
    const fp = SQ.fingerprint(snap);
    if (fp !== tm.fp) { if (tm.fp !== null) tm.moved = now(); tm.fp = fp; tm.since = null; tm.idx = -1; if (tm.fired !== null && tm.fired !== fp) tm.fired = null; } // the run moved
    const turns = RM.turnsOf(snap, workers);
    if (turns !== tm.turns) { tm.turns = turns; tm.idx = RM.laterStall(tm.idx); } // a turn ended with no row written: what follows is a later stall
    if (snap.run && snap.run.paused_at != null) tm.paused = now(); // a resume restarts the reminders' span (a pause writes no task row)
    const t = now();
    const read = readings(snap, workers, seen);
    if (!read) { tm.since = null; return []; }
    const { st, halts } = read;
    if (tm.since === null) tm.since = t;
    const held = RM.operatorPauseOnly(st, halts, snap, workers); // the operator's own pause is all it waits on: the first wake goes as ever, no reminder does
    if (tm.held && !held) tm.since = t; // the pause ended: a resumed worker gets the threshold to start its turn before the reminders go on, at the slot the quiet has reached
    tm.held = held;
    // The reminder slot from store facts and the clock (stall-remind.cjs); the first wake stays on this process's own sight of the quiet (tm.since), so a restart only delays it.
    const q = RM.quietSince(snap, workers, awake), span = q === null ? null : age(Math.max(q, tm.paused, tm.moved), t), slot = span === null ? -1 : RM.indexOf(span);
    const remind = !held && reminders && SQ.thresholdMs() === SQ.STALL_WAKE_MS && slot >= 1 && slot > tm.idx; // a stall whose span the store shows past the first slot is told once, as that slot's reminder: its first wake is not the time wake followed by a reminder on the next poll
    if (age(tm.since, t) < SQ.thresholdMs() || (!remind && tm.fired !== null)) return []; // a reminder waits the threshold of this process's own sight too: none on the first quiet poll after a hand-back wake
    tm.fired = fp; tm.idx = remind ? slot : Math.max(tm.idx, 0);
    const ids = ST.idsOf(st, halts);
    const secs = Math.round(age(tm.since, t) / 1000), lead = remind ? RM.head(span) : `belay: stalled ${secs}s`;
    const stale = workers.some((w) => w.run_id === runId && require('./wake.cjs').isMidTurn(w)); // mid-turn on a stream gone quiet
    const parts = { st, halts, lead, stale }, text = ST.compose(parts);
    rec.raised.push({ via: 'time', task_ids: ids });
    const w = { event: 'stalled', worker_id: `stall-time:${runId}:${require('node:crypto').createHash('sha1').update(`${fp}|${turns}`).digest('hex').slice(0, 16)}${remind ? `:r${slot}` : ''}`, turn: 0, seq: SQ.maxSeq(snap), task_ids: ids, text, established_by: 'task.list, policy.list, integration.list and worker.list: nothing moving past the threshold' };
    composed.set(w, parts);
    return [w];
  }

  // The stall readings of a snapshot (stall-quiet.cjs) for the time wake and the close: { st, halts } or null when the run is moving, paused or owes nothing.
  function readings(snap, workers, seen = null) {
    const t = now();
    let act = null; // the owner's recorded checks: read once a poll, and only when an evaluation older than its start grace asks (stall-moving.cjs)
    const ctx = { now: t, awake, ...(pidAlive ? { pidAlive } : {}), activity: () => act || (act = activity ? activity() : dataDir ? require('../core/activity.cjs').read(dataDir, t).items : []) };
    const owed = SQ.stallOf(snap, workers, seen, ctx), halts = SQ.haltedOf(snap, workers, seen, ctx); // a halted task hides from stallOf (its wake has gone): named beside
    return !owed && !halts.length ? null : { st: { ...ST.NONE, ...(owed || {}), runTasks: mine(snap.tasks, runId).map((x) => x.id) }, halts }; // runTasks: a held step's holder task is named only when it is a task row of the run
  }

  // At the idle close, with nothing else holding it: -> the wake to write instead of closing, or null to close. `snap` as for poll; without a
  // usable one, and with a plan in the store, the run's tasks are read. A run with no plan is checked for cut-off evaluations only (cutAtClose). A failed read says nothing and the
  // close goes ahead, as the pre-close notice does.
  async function atClose(snap0, workers = null) {
    let snap = snap0;
    let tasks = snap && !snap.failed && Array.isArray(snap.tasks) ? snap.tasks : null;
    if (tasks && core && core.task && typeof core.task.list === 'function') { // a task that ended since the snapshot was read is not named: the wake is built from the rows as they are now
      try {
        const end = new Map((((await core.task.list({})) || {}).tasks || []).filter((t) => t.state === 'done' || t.state === 'cancelled').map((t) => [t.id, t]));
        if (tasks.some((t) => end.has(t.id) && t.state !== end.get(t.id).state)) { tasks = tasks.map((t) => (end.has(t.id) && t.state !== end.get(t.id).state ? { ...t, state: end.get(t.id).state, seq: Math.max(Number(t.seq) || 0, Number(end.get(t.id).seq) || 0) } : t)); snap = { ...snap, tasks }; }
      } catch { /* the snapshot stands; a failed read says nothing */ }
    }
    if (!tasks) {
      if (!planned()) return cutAtClose();
      try { tasks = ((await core.task.list({})) || {}).tasks || []; } catch { rec.closed_open = null; rec.close_read_failed = true; return null; }
    }
    if (!planned() && !isPlanned(tasks, runId)) return null;
    const queued = SQ.usable(snap) ? require('./review-wait.cjs').queuedIds(require('./policy-carried.cjs').carriage(snap).firstDue, tasks, workers, snap.steps) : new Set(); // behind a busy reviewer: a wait on it, named by the held step
    const open = openOf(tasks, runId).filter((t) => !queued.has(t.id));
    const ids = open.map((t) => t.id).sort();
    const un = SQ.usable(snap) ? SQ.unmergedOf(snap) : []; // done work its plan merges, not merged, nothing at work on it: only from a whole snapshot, which carries the steps and integrations
    // What the time wake would name beyond those: halted work, a step due or held, a cause unknown, a handed-back task nobody carries (stale results included),
    // read with the same readings. Only from a whole snapshot and the worker rows; a run still moving by those readings adds nothing here.
    const read = SQ.usable(snap) && Array.isArray(workers) ? readings(snap, workers) : null;
    const extra = read ? ST.idsOf(read.st, read.halts).filter((id) => !ids.includes(id) && !un.includes(id)) : [];
    if (!ids.length && !un.length && !extra.length) { rec.closed_open = null; return null; }
    const now = read ? SQ.fingerprint(snap) : stateOf(tasks, runId);
    if (now !== closeState) {
      closeState = now;
      if (extra.length) return wake(ids.concat(un, extra), ST.compose({ st: read.st, halts: read.halts, lead: 'belay: stalled at the close', tail: ' The run closes when you next end a turn.', everyKind: true }), 'close', tasks);
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const readyIds = ids.filter((id) => ready(byId.get(id), byId)), waiting = ids.length - readyIds.length;
      const shown = waiting ? readyIds.concat(ids.filter((id) => !readyIds.includes(id))) : ids; // the ready ones first: those are the ones to start
      const note = waiting ? ` (${readyIds.length ? `${readyIds.length} ready: ${names(readyIds, 4)}; ` : ''}${waiting} waiting on dependencies)` : '';
      const tailOf = (j) => (un.length ? ` ${un.length} done, not landed, no step or fix round at work${j ? `: ${names(un, j)}` : ''}.` : '');
      const all = ids.concat(un);
      return wake(all, fitClose((l, j) => `belay: stalled: ${ids.length ? (l === null ? `${plural(ids.length)}, nobody assigned.` : `${plural(ids.length)}, nobody assigned${note}: ${l}.`) : ''}${tailOf(j)} The run closes when you next end a turn with no worker mid-turn, and ${ids.length ? 'they stay open' : 'it stays unlanded'}.`, shown.length ? shown : un, Math.min(3, un.length)), 'close', tasks);
    }
    rec.closed_open = ids.concat(un, extra); // told, and the orchestrator ended its turn with nothing changed: the close goes ahead, and the receipt says so
    return null;
  }

  // The close of a run with no plan: only the hand-backs whose evaluation the end of an earlier life cut off are named (policy-rounds.cjs cutOff), once: with no plan nothing
  // makes that evaluation up, and no turn end is left to wake with. A task the owner records a check of as running is being evaluated now.
  async function cutAtClose() {
    if (!core || !core.task || typeof core.task.list !== 'function') return null;
    let tasks, ids;
    try {
      tasks = ((await core.task.list({})) || {}).tasks || [];
      ids = (await require('./policy-rounds.cjs').readFailures(core, runId, tasks)).filter((f) => f.cut).map((f) => f.task_id).sort();
    } catch { return null; }
    const running = !ids.length ? [] : activity ? activity() : dataDir ? require('../core/activity.cjs').read(dataDir, now()).items : [];
    ids = ids.filter((id) => !running.some((i) => Array.isArray(i.task_ids) && i.task_ids.includes(id)));
    const was = closeState; closeState = `cut:${ids.join(',')}`;
    if (!ids.length || was === closeState) { rec.closed_open = ids.length ? ids : null; return null; }
    return wake(ids, fit((l) => `belay: stalled: ${ids.length} handed back but not evaluated, the worker ended first: ${l}. Call task_evaluate to run the checks. The run closes when you next end a turn.`, ids), 'close', tasks);
  }

  return { poll, pollSettled, settle, atClose, record: () => ({ raised: rec.raised.slice(), closed_open: rec.closed_open, ...(rec.close_read_failed ? { close_read_failed: true } : {}) }) };
}

// The run's one watcher, kept on its state, so the poll and the idle close share what each has named.
// With `ctx.awakeTime` the watcher gets an awake clock kept by a timer of its own (awake-clock.cjs keepTicking); `state.stallTicker.stop()` ends it.
function of(state, ctx) {
  if (state.stallWatch) return state.stallWatch;
  if (ctx && ctx.awakeTime) {
    const AC = require('./awake-clock.cjs');
    const now = ctx.now || (() => Date.now()), awake = AC.createAwakeClock({ now });
    state.stallTicker = AC.keepTicking(awake, { now, ...(ctx.awakeTimer || {}) });
    ctx = { ...ctx, awake };
  }
  return (state.stallWatch = createStallWatcher(ctx));
}

module.exports = { createStallWatcher, untaken, of, IDS };
