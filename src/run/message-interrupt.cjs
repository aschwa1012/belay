'use strict';
// message-interrupt.cjs — worker_message's interrupt option, and what it says about the plan's step.
//
// What a plain message to a mid-turn worker becomes is midturn.cjs's to say (read inside the running turn at a tool result, or the
// next turn). With `interrupt: true` the running turn is cut first and the text follows it: the mechanism is the stream-json interrupt
// (pause-interrupt.cjs `sendInterrupt`) then the ordinary stdin write, NOT a pause and resume. A pause parks the worker (kills its
// process, relaunches it with --resume): that proves a cut too, but it replaces the pid, drops the worker's background tasks and costs a
// cold cache. The interrupt keeps the process, the session and the lease keep-alive, and its proof is two facts the stream gives: the
// interrupt's own control_response (with the `still_queued` list it carries), and the cut turn's `result` (error_during_execution).
//
// Order, all in one tick up to the first await: the mid-turn check, a turn waiter, the interrupt write. A result already in the pipe when
// the interrupt is written lands on that waiter too, and its subtype (success, not error_during_execution) says nothing was cut. The text is
// written only after the turn has ended, and only after the refusals are re-run (a stop, pause or compaction may have arrived meanwhile).
// While an interrupt is in flight (`w.interrupting`, with a `done` promise), a PLAIN message waits for it (the plan's own assign, a cancel
// notice and a notes reflection are plain messages and must not fail on it); a second interrupt is refused E_BUSY.

const { sendInterrupt } = require('./pause-interrupt.cjs');
const { fail } = require('./errors.cjs');
const MT = require('./midturn.cjs');

const INTERRUPT_MS = 5000; // the control_response, the same bound a pause gives it
const END_MS = 5000; // then the cut turn's result
const bounds = () => {
  const n = Number(process.env.BELAY_INTERRUPT_MS);
  return process.env.BELAY_TEST_MODE === '1' && Number.isInteger(n) && n > 0 ? { interruptMs: n, endMs: n } : { interruptMs: INTERRUPT_MS, endMs: END_MS }; // the knob is test-only
};

// A worker holding a task: what an interrupt does to the plan's step. The process and lease are kept, so no death is seen. `lease` is the
// task's lease as the core says now (null: none; undefined: not read): a hand-back is owed only while this worker holds it unreleased.
function taskFacts(w, applied, lease) {
  if (!w.taskId) return {};
  const mine = lease && lease.holder === w.id;
  const owed = mine && !lease.released_at ? 'the hand-back is still owed'
    : lease === undefined ? 'the lease could not be read, so whether a hand-back is owed is not known'
      : mine ? 'the lease was already released, so the hand-back reached the core and no second one is owed'
        : 'this worker holds no lease on the task now';
  return { task: { task_id: w.taskId, plan_step: `lease kept (process and keep-alive untouched), no death seen, ${applied ? 'the cut turn is an ordinary turn end' : 'no turn was cut'}; ${owed}` } };
}

// What the interrupt's own response says stays queued behind the cut: read, never assumed.
const queuedNote = (q) => (Array.isArray(q)
  ? (q.length ? `${q.length} earlier message(s) were still queued and are read before it` : 'the interrupt reported no earlier message still queued')
  : 'the interrupt\'s response did not say what stays queued');

async function waitForInterrupt(w) { while (w.interrupting) await w.interrupting.done; }

function refuseIfInterrupting(w) {
  if (w.interrupting) fail('E_BUSY', `worker ${w.id} has an interrupt in flight (since ${new Date(w.interrupting.at).toISOString()}); retry when it returns`, { worker_id: w.id, op: 'interrupt' });
}

// h: { w, text, checks: () => held (the refusal ladder again, returns assertTakesMessage's answer), send: (text) => Promise<bytes>,
//      lease: () => Promise<the task's lease | null | undefined> }
async function interruptMessage(h) {
  const { w, checks, send } = h;
  let text = h.text;
  if (!MT.isMid(w)) { // between turns: nothing to cut, a plain message that says so
    const bytes = await send(text);
    return { channel: 'stdin', bytes, pid: w.pid, turn: w.turns + 1, ...MT.plainFacts(w, false), interrupt: { requested: true, applied: false, reason: 'the worker was between turns, so there was no turn to cut; the text started the next one' } };
  }
  if (!w.readyAt) fail('E_BUSY', `worker ${w.id} is starting, and an interrupt needs a worker that has finished starting; retry when it is ready`, { worker_id: w.id, state: 'starting' });
  const { interruptMs, endMs } = bounds();
  const cut = w.turns + 1; const pid = w.pid; const sessionId = w.sessionId;
  let finished; const done = new Promise((r) => { finished = r; });
  w.interrupting = { at: Date.now(), done };
  let waiter = null;
  try {
    // One tick, no await between the three: the check above, the waiter, the interrupt on the wire.
    let ended; const endP = new Promise((r) => { ended = r; });
    let endV = null; waiter = (v) => { endV = v; ended(v); }; w.turnWaiters.push(waiter);
    const ir = await sendInterrupt(w, interruptMs);
    const proof = { mechanism: 'stream-json interrupt, then stdin write (no pause)', turn: cut, pid, session_id: sessionId, interrupt_sent: ir.sent, response: ir.response_subtype, response_ms: ir.response_ms, still_queued: ir.still_queued };
    if (!ir.sent) fail('E_SUBSTRATE', 'claude-code worker has no live stdin to take an interrupt; the message was not sent', { worker_id: w.id, message_sent: false, interrupt: proof });
    if (ir.response_subtype !== 'success' && !endV) {
      fail('E_SUBSTRATE', `worker ${w.id} did not acknowledge the interrupt within ${interruptMs} ms (response ${ir.response_subtype}); the message was NOT sent and it is unknown whether turn ${cut} was cut`, { worker_id: w.id, message_sent: false, interrupt: proof });
    }
    if (!endV) { // acknowledged, the cut turn's result not seen yet
      let timer; const bound = new Promise((r) => { timer = setTimeout(() => r(null), endMs); if (timer.unref) timer.unref(); });
      await Promise.race([endP, bound]); clearTimeout(timer);
    }
    if (!endV) fail('E_BUSY', `worker ${w.id} acknowledged the interrupt but turn ${cut} had not ended within ${endMs} ms; the message was NOT sent`, { worker_id: w.id, message_sent: false, interrupt: proof });
    if (endV.exited) fail('E_SUBSTRATE', `worker ${w.id} exited during the interrupt; the message was not sent`, { worker_id: w.id, message_sent: false, interrupt: proof, exit_code: endV.exit_code, exit_signal: endV.exit_signal });
    const result = endV.failed ? 'turn_failed' : (endV.subtype || null);
    const applied = ir.response_subtype === 'success' && result === 'error_during_execution';
    const iv = {
      requested: true, applied, ...proof, turn_result: result,
      ...(applied ? { turns_after: w.turns, basis: 'the interrupt was acknowledged and the turn then ended error_during_execution; the stream cannot tell a cut from an execution error that coincided' } : { reason: 'the turn ended with a result that was not a cut (it finished on its own), so nothing was interrupted; the text started the next turn' }),
    };
    const held = checks(); // a stop, a pause or a compaction may have arrived while the turn ended; each refuses here, with the interrupt named
    if (held && held.queued) return { channel: 'queued', ...held, pid: w.pid, turn: w.turns + 1, interrupt: iv, ...taskFacts(w, applied, await h.lease()) };
    if (held && held.flush) text = [...held.flush, text].join('\n\n');
    const bytes = await send(text);
    const facts = MT.plainFacts(w, false);
    if (applied) facts.note = `turn ${cut} was cut by the interrupt; this message was written next. ${queuedNote(ir.still_queued)}`;
    return { channel: 'stdin', bytes, pid: w.pid, turn: w.turns + 1, ...facts, session_id: w.sessionId, interrupt: iv, ...taskFacts(w, applied, await h.lease()) };
  } catch (e) {
    if (e && e.detail && e.detail.message_sent === undefined) { // a refusal after the interrupt went out: the text is not sent, the turn may have been cut
      e.message += ' (the interrupt had already been sent; the message was not)'; e.detail = { ...e.detail, message_sent: false, interrupt_sent: true };
    }
    throw e;
  } finally {
    if (waiter) { const i = w.turnWaiters.indexOf(waiter); if (i >= 0) w.turnWaiters.splice(i, 1); }
    w.interrupting = null; finished();
  }
}

module.exports = { bounds, plainFacts: MT.plainFacts, refuseIfInterrupting, waitForInterrupt, interruptMessage, INTERRUPT_MS, END_MS };
