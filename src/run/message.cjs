'use strict';
// message.cjs — worker_message, moved verbatim out of manager.cjs to keep that file under its line budget. A Claude Code worker takes
// the text on its stdin; a Codex worker, whose previous process has exited by design, gets a new resume process. Refused E_BUSY while
// a stop, restart or resume holds the worker (lifecycle.cjs). During a harness /compact a Claude Code message is queued (ADR 0058,
// compaction.cjs queueIfCompacting), and only after those refusals: a message is never held for a worker that is being stopped.

const P = require('./process.cjs');
const PI = require('./pid-identity.cjs'); // ADR 0039
const W = require('./worker.cjs');
const LC = require('./lifecycle.cjs');
const { fail } = require('./errors.cjs');
const { holdForLaunch, leaseField, leaseNote, lostNote } = require('./restart.cjs');
const RG = require('./relaunch-guard.cjs'); // ADR 0026 amendment 2: a death during a relaunch keeps its lease
const MI = require('./message-interrupt.cjs'); // the interrupt option
const MT = require('./midturn.cjs'); // what a mid-turn message says, from the stream's turn boundaries

const now = () => Date.now();

// The task lease as the core says now (the interrupt's plan_step line reads it): null when there is none, undefined when it could not be read.
async function taskLease(w, core) {
  if (!w.taskId) return null;
  try { return ((await core.task.get({ task_id: w.taskId })) || {}).lease || null; } catch { return undefined; }
}

function createMessage({ core, ctx, forWorker, refuseIfPaused, sendStdin, launch, guarded, writeRow }) {
  return async function message({ worker_id, text: given, interrupt }) {
    let text = given;
    const w = await forWorker(worker_id);
    if (interrupt !== undefined && typeof interrupt !== 'boolean') fail('E_ARGS', 'message interrupt must be true or false', { worker_id });
    if (interrupt === true && w.substrate !== 'claude-code') fail('E_SUBSTRATE', `interrupt is not built for ${w.substrate} workers: a Codex turn is a process with no interrupt channel. Use worker_stop, then worker_restart; a plain message (no interrupt) starts a new turn once the current one has ended`, { worker_id, substrate: w.substrate, interrupt_supported: false, use: ['worker_stop', 'worker_restart'] });
    if (interrupt === true) MI.refuseIfInterrupting(w); else await MI.waitForInterrupt(w); // a second interrupt is refused; a plain message waits behind the one in flight
    refuseIfPaused(w); LC.refuseMessageDuringOp(w);
    if (typeof text !== 'string' || !text) fail('E_ARGS', 'message needs text');
    if (w.substrate === 'claude-code') {
      const held = W.assertTakesMessage(w, fail, P.pidAlive, text); // live stdin; queued during a harness /compact (ADR 0058)
      if (held && held.queued) return { worker_id, channel: 'queued', ...held, pid: w.pid, turn: w.turns + 1, ...(interrupt ? { interrupt: { requested: true, applied: false, reason: 'the worker is compacting its context and an interrupt would cut the compaction; the text is queued and written when it ends' } } : {}) };
      if (held && held.flush) text = [...held.flush, text].join('\n\n'); // left queued behind an expired compaction: written first
      if (interrupt) { // cut the running turn first; the same refusals run again before the text is written (message-interrupt.cjs)
        const send = async (t) => { const { sent } = await W.turnStarted(w, ctx, () => sendStdin(w, t)); w.lastEventAt = now(); return sent; };
        return { worker_id, ...(await MI.interruptMessage({ w, text, send, lease: () => taskLease(w, core), checks: () => { refuseIfPaused(w); LC.refuseMessageDuringOp(w); return W.assertTakesMessage(w, fail, P.pidAlive, text); } })) };
      }
      const wasMid = MT.isMid(w); const wasTool = MT.toolOpen(w); // read before the write: a write clears turnEnded
      // A message starts a turn, mid-turn again until the next `result` (`launch` resets this per process).
      // 5b fix round, finding 4: the send runs INSIDE turnStarted, before its own await, so no window is
      // left between the liveness check above and the write for a death to land in.
      const { sent: bytes } = await W.turnStarted(w, ctx, () => sendStdin(w, text));
      w.lastEventAt = now();
      if (wasMid) MT.noteWrite(w, w.turns + 1, wasTool); // worker_last_reply reports what became of it
      return { worker_id, channel: 'stdin', bytes, pid: w.pid, turn: w.turns + 1, ...MT.plainFacts(w, wasMid, wasTool) };
    }
    // Codex: the previous process has exited by design, so a message is a new resume process
    // (ADR 0001 §4, ADR 0008 §6). Returns at once with the new pid; the turn lands later.
    require('./shutdown-gate.cjs').refuse(ctx.shutdownFlags, 'message', { worker_id }); // a relaunch is a start: none once shutdown has begun
    if (w.state === 'stopped') fail('E_SUBSTRATE', `codex worker ${worker_id} is stopped, so it takes no message (a stopped Claude Code worker is refused the same way); worker_restart it to resume its thread`, { worker_id, substrate: w.substrate, state: w.state, stopped_by: w.stoppedBy || null }); // a stop finishes a Codex worker as it does a Claude Code one
    if (!w.sessionId) fail('E_SUBSTRATE', 'codex worker has no thread id to resume', { worker_id, substrate: w.substrate, state: w.state });
    const foreign = !w.child && await PI.verifiedLive(w); // by identity, never the pid number alone: an idle worker's pid is free for reuse
    // ADR 0026 amendment 2 (proposed): from here until launch() has moved w.launches, a death of this worker keeps its lease.
    LC.refuseMessageDuringOp(w); RG.refuseIfRelaunching(w, 'message'); // ADR 0026 amendment 2: one relaunch at a time, checked in the tick the flag is set
    let carried = null;
    const stopCallsAtEntry = w.stopCalls || 0; // a stop that lands during the awaits below closes the worker: the message is refused, never launched
    const hold = await RG.relaunching(w, writeRow, async () => {
      await w.queue; // the previous turn's rows land first (a death meanwhile keeps the lease: relaunch-guard.cjs)
      const held = await holdForLaunch(w, core); carried = w.lostPending; // what this launch's text carries (a later message may apply again before ready)
      LC.refuseMessageDuringOp(w); text += leaseNote(held) + lostNote(w); // ADR 0026 amendment 2; the tasks it no longer holds (lost-tasks.cjs) // before the checks below: they and the spawn stay one tick, so two concurrent messages still start one process
      if (w.state === 'stopped' || (w.stopCalls || 0) !== stopCallsAtEntry) fail('E_SUBSTRATE', `codex worker ${worker_id} was stopped while this message was being sent, so no turn was started; worker_restart it to resume its thread`, { worker_id, substrate: w.substrate, state: w.state, stopped_by: w.stoppedBy || null });
      // An adopted worker whose process is still alive is one a previous adapter owns. belay is not
      // its parent (invariant 1), so it cannot see that turn end, and starting a second process on
      // the same worktree is the one thing one-process-per-turn exists to prevent. Stop it first.
      if (!w.child && foreign) {
        fail('E_SUBSTRATE', 'codex worker is a live process this adapter did not spawn, so it cannot be given a turn; stop it first', { worker_id, substrate: w.substrate, state: w.state, pid: w.pid, adopted: true });
      }
      // A Codex turn's end is written (`idle`) before its process exits, so a process still alive after its turn ended is exiting, not
      // working: the refusal says so, and that a retry will go through. A process with no turn end yet is mid-turn.
      if (w.child && P.pidAlive(w.pid) && w.turnEnded) {
        fail('E_SUBSTRATE', `codex worker ${worker_id}'s previous turn is still exiting; retry in a moment`, { worker_id, substrate: w.substrate, state: w.state, pid: w.pid, exiting: true });
      }
      if (w.child && P.pidAlive(w.pid)) {
        fail('E_SUBSTRATE', 'codex worker is mid-turn; one process per turn', { worker_id, substrate: w.substrate, state: w.state, pid: w.pid });
      }
      await launch(w, { resume: w.sessionId, prompt: text, path: 'message' });
      return held;
    });
    await guarded(w, async () => {
      w.parser.noteStdinWrite();
      await writeRow(w, 'running');
    });
    W.waitReady(w, 60000).then((ready) => { if (ready) require('./lost-tasks.cjs').stated(w, carried); }, () => {}); // the resume turn is ready: its text (prompt) has reached it
    return { worker_id, channel: 'codex-resume', bytes: Buffer.byteLength(text, 'utf8'), pid: w.pid, turn: w.turns + 1, ...leaseField(hold) };
  };
}

module.exports = { createMessage };
