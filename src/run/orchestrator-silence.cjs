'use strict';
// orchestrator-silence.cjs — a headless orchestrator turn that has gone quiet.
//
// A turn that never ends is nothing the run could see: `timeout_ms` is unset unless the spec sets it, and silent-worker.cjs watches workers only. A
// hung model call in the orchestrator's first turn, or in any turn that has begun, then held the run open for good. This is the same rule a worker gets:
// if the orchestrator has produced no output for the run's `silent_after_ms` (unset: five minutes) while a turn is open, the turn is SILENT.
//
// What counts as output is the child's stdout, dated by the run's own clock when each chunk arrives, with one exception. Claude Code answers every message
// belay writes to its stdin with `command_lifecycle` lines (queued, started, completed) that carry that message's uuid, even while the model call is hung.
// Those lines say nothing about the model, and belay's own notices (a wake, a reminder, the notices before a close) would otherwise restart the count for ever,
// so a line that acknowledges a write belay made (the uuid is one `wrote` was given) does not count, whatever its state. Everything else does: model text,
// tool calls, tool heartbeats, thinking lines, raw output that is not JSON, a partial line, and a `command_lifecycle` for a uuid belay did not write. A chunk
// counts if any line in it does. A thinking model streams about once a second and a running tool sends a heartbeat about every 30 s; a long text block with
// no thinking, or a large tool input (about 2 s per KB), is quiet for as long as it takes, which is why the threshold is minutes.
//
// Silence changes one thing. An open turn holds the run open (the idle close runs only between turns); a silent one releases that hold, and the idle
// close's own holds then decide: a worker mid-turn, an unanswered write (until its own timeout, `mcp_tool_timeout_ms`), a plan step due, a release
// evaluation, a pause. Output from the orchestrator clears the silence. Nothing is killed here: the close is the ordinary stdin close with its ordinary
// close-grace bound, and its `ended_by` is `reason()`, which does not say "stdin closed" (that sentence is how a run ended by its own rule is told apart).
//
// The quiet is counted in awake time (awake-clock.cjs, ticked once a second by a timer of its own that never keeps the process alive, and by `check`
// itself), so a laptop that slept is not taken for a model that hung. `now` and `ticking` are the seams: a test passes its own clock and ticks it by hand.

const AC = require('./awake-clock.cjs');
const { DEFAULT_MS } = require('./silent-worker.cjs'); // the same five minutes a worker gets when the spec says nothing

const secs = (ms) => Math.round(ms / 1000);

function createOrchestratorSilence({ thresholdMs = null, now = () => Date.now(), ticking = false } = {}) {
  const threshold = Number.isSafeInteger(thresholdMs) && thresholdMs > 0 ? thresholdMs : DEFAULT_MS;
  const awake = AC.createAwakeClock({ now });
  let ticker = ticking ? AC.keepTicking(awake, { now }) : null;
  let last = null; // when the child's stdout last produced output
  let seen = null; // the latest silence found, whether or not the run ended by it
  let partial = false; // the last chunk ended inside a line: the next chunk's first bytes finish a line that already counted
  const wrote = new Set(); // the uuids of the messages belay wrote to the child's stdin
  // One complete line: is it Claude Code's acknowledgement of a write belay made?
  const isAck = (line) => {
    let j;
    try { j = JSON.parse(line); } catch { return false; }
    return !!j && j.type === 'command_lifecycle' && typeof j.command_uuid === 'string' && wrote.has(j.command_uuid);
  };
  return {
    threshold_ms: threshold,
    // Every message belay writes to the child's stdin, by the uuid it carries.
    wrote(uuid) { if (uuid) wrote.add(uuid); },
    // Every stdout chunk of the child. Output unless every line in it is a complete acknowledgement of a belay write.
    noteChunk(chunk, at = now()) {
      const segs = (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)).split('\n');
      const endsPartial = segs[segs.length - 1] !== ''; // text after the last newline: a line not yet whole
      let output = partial || endsPartial;
      for (let i = 0; !output && i < segs.length; i += 1) if (segs[i].trim() && !isAck(segs[i].trim())) output = true;
      partial = endsPartial;
      if (output) last = at;
    },
    // The silence of the open turn right now, or null: { since, quiet_ms, threshold_ms }. The caller says whether a turn is open.
    check(at = now()) {
      awake.tick(at); // a suspend is recorded before it is measured, whatever order the timers fired in
      if (last === null) return null;
      const quiet = awake.awakeMs(last, at);
      if (quiet < threshold) return null;
      seen = { since: last, quiet_ms: quiet, threshold_ms: threshold };
      return seen;
    },
    reason: (f) => `the orchestrator's turn went silent: no output for ${secs(f.quiet_ms)} s (limit ${secs(f.threshold_ms)} s of awake time) while no worker was mid-turn; its stdin was closed. If that turn was in fact healthy, raise silent_after_ms in the run spec; the stream is stream.jsonl in the run's orchestrator_dir (see the receipt)`,
    tick: (at = now()) => awake.tick(at),
    record: () => ({ threshold_ms: threshold, last_silent: seen }),
    stop() { if (ticker) { ticker.stop(); ticker = null; } },
  };
}

module.exports = { createOrchestratorSilence };
