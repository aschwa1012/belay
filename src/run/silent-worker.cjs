'use strict';
// silent-worker.cjs — ADR 0074 amendment 17. A Claude Code worker is SILENT when its process is alive, the model owes it nothing it has
// been given to do (the last thing in its stream is a tool result, a session start or a message written to it, never an open tool call
// and never a finished turn), and its stream has had no event of any kind for longer than the run's threshold. That is a hung model call:
// a tool in flight is a tool running (tests can run ten minutes) and is not silent by this rule however long it takes, and a turn that
// ended is idle, not silent.
//
// Derived, never self-reported (invariant 4): every input is this manager's own view of the stream it parents and of the process it
// started. A healthy long response is not silent because Claude Code streams `thinking_tokens` events about once a second while it
// thinks and `tool_progress` heartbeats while a tool runs, and each is an event here (parsers.cjs turns every line it does not name into a
// `raw` event, and worker.cjs ingest dates `lastEventAt` from every event). A model response that streams neither (text with no thinking)
// emits nothing until its message is complete, so the threshold must be longer than the longest such response: the default is five minutes,
// and the longest tool-result-to-reply gap in the recorded 0.4.0 runs, a healthy one, was 65 s.
//
// The mark is written to the worker's row (`silent_since`: when the silence began, the last event's own time; `silent_kind`: that event's
// kind) the one time the threshold is crossed, and cleared by the next event of any kind. Nothing is written while a worker is not silent.
// Assistant text with no call open clears "reply owed" (the turn is about to end), so a hang after a text or thinking block and before the next block is not caught.
// Codex is not covered: a Codex worker is one process per turn with no model call between a tool result and its next step on a stream
// belay parses, so the rule has no meaning there and `check` does nothing for it.

const DEFAULT_MS = 300000; // five minutes; the run's `silent_after_ms` lever overrides it
const LEVER_TTL_MS = 30000; // how long a read of the run row's lever is reused

const state = (w) => w.sil || (w.sil = { open: 0, owes: false, since: 0, last: null, marked: null });
const label = (e) => (e.kind === 'raw' ? `raw ${e.raw_type || 'line'}` : e.kind);

// A launch starts the per-process facts over: the old process's open calls are gone with it.
function reset(w) { w.sil = { open: 0, owes: false, since: 0, last: null, marked: null }; }

// A message written to the worker: the quiet clock restarts at the write, and a reply is owed once no tool call is open. The open count is kept: Claude Code 2.1.321
// reads a message written during a turn with tool calls INSIDE that turn, at the next tool result, with no new init and no second result (so the count falls as
// the results arrive and the reply is owed after the last), while a message written as the model generates text with no tool call runs as a second turn after the
// first ends (a turn_end, then a new init: the count is zero and ready owes the reply). A call open at the write, a permission request waiting on a person
// included, stays open.
function begin(w, at = Date.now()) { const s = state(w); s.owes = true; s.since = at; }

// One stream event. `ctx` is given at ingest so a silence the next event ends is cleared on the row.
function note(w, e, ctx) {
  const s = state(w);
  switch (e.kind) {
    case 'ready': s.open = 0; s.owes = true; break;
    case 'tool_use': s.open += 1; s.owes = false; break;
    case 'tool_result': s.open = Math.max(0, s.open - 1); if (s.open === 0) s.owes = true; break;
    case 'assistant_text': if (s.open === 0) s.owes = false; break;
    case 'turn_end': case 'turn_failed': s.open = 0; s.owes = false; break;
    default: break; // raw lines, bg_task, call_context and the rest change what the model owes nothing; they only date the stream
  }
  s.last = { at: e.at, kind: label(e) };
  if (s.marked && ctx && ctx.writeRow) {
    s.marked = null; // the next event of any kind ends it
    w.queue = w.queue.then(() => (w.settled || w.state !== 'running' ? null : ctx.writeRow(w, 'running'))).catch((err) => {
      w.lastError = { where: 'worker.write/silent-clear', code: err && err.code, message: err && err.message };
    });
  } else if (s.marked) s.marked = null;
}

// The threshold: the manager's own override (tests), else the run row's lever, else the default. The row is read at most every LEVER_TTL_MS.
async function thresholdOf(ctx, t) {
  if (Number.isSafeInteger(ctx.silentAfterMs) && ctx.silentAfterMs > 0) return ctx.silentAfterMs;
  const c = ctx.silentLever;
  if (c && t - c.at < LEVER_TTL_MS) return c.ms;
  let ms = DEFAULT_MS;
  try {
    const run = ctx.core && ctx.core.run && ctx.core.run.get ? ((await ctx.core.run.get({})) || {}).run : null;
    if (run && Number.isSafeInteger(run.silent_after_ms) && run.silent_after_ms > 0) ms = run.silent_after_ms;
  } catch { /* the default stands; a failed read is not a reason to call anyone silent sooner */ }
  ctx.silentLever = { at: t, ms };
  return ms;
}

// The record's silence facts at `t`, or null when it is not silent: { since, kind, quiet_ms }. Pure but for `ms`.
function silentFact(w, t, ms, pidAlive, awake = null) {
  if (w.substrate !== 'claude-code' || !w.child || w.settled || w.state !== 'running' || !w.readyAt || !w.pid) return null;
  if (w.stopRequested || w.parkRequested || w.op || w.restartInFlight || w.relaunching != null) return null; // someone is stopping, parking or restarting it
  if (w.cp && w.cp.inflight) return null; // a harness /compact is a long call of its own
  const s = w.sil;
  if (!s || !s.owes || s.open !== 0) return null;
  const from = Math.max(w.lastEventAt || 0, s.since || 0, w.readyAt || 0);
  if (!from) return null;
  const quiet = awake ? awake.awakeMs(from, t) : t - from; // awake time only: a host that slept is not a model that hung (awake-clock.cjs)
  if (quiet < ms) return null;
  if (pidAlive && !pidAlive(w.pid)) return null; // a dead pid is the death detector's, not a silence
  return { since: from, kind: s.last ? s.last.kind : (w.lastEventAt ? 'event' : 'ready'), quiet_ms: quiet };
}

// The manager's pid poll calls this for each record. At most one row write a silence; `t` is the clock, injected by a test.
function check(w, ctx, t = Date.now(), pidAlive = require('./process.cjs').pidAlive) {
  const s = w.sil;
  if (!s || s.marked || s.checking || !s.owes || s.open !== 0) return null; // the cheap facts first: the run row is read only for a worker that could be silent
  s.checking = true;
  return thresholdOf(ctx, t).then(async (ms) => {
    const f = silentFact(w, t, ms, pidAlive, ctx.awake);
    if (!f || s.marked || w.sil !== s) return null;
    s.marked = { since: f.since, kind: f.kind, at: t, threshold_ms: ms };
    const p = w.queue.then(() => (w.settled || w.state !== 'running' || !s.marked ? null : ctx.writeRow(w, 'running'))).catch((e) => { w.lastError = { where: 'worker.write/silent', code: e && e.code, message: e && e.message }; });
    w.queue = p;
    await p;
    return s.marked ? { worker_id: w.id, ...s.marked } : null;
  }).catch(() => null).finally(() => { s.checking = false; });
}

// The row's two columns for a write in `state`: the mark while the worker is running and silent, else null (a write that carries null clears it).
function rowFields(w, state) {
  const m = state === 'running' && w.sil && w.sil.marked ? w.sil.marked : null;
  return { silent_since: m ? m.since : null, silent_kind: m ? m.kind : null };
}

module.exports = { DEFAULT_MS, LEVER_TTL_MS, reset, begin, note, check, silentFact, rowFields, thresholdOf };
