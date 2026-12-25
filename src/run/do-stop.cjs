'use strict';
// do-stop.cjs — the stop sequence of one worker (graceful close of stdin, then the subtree and the exact pid,
// ADR 0011 section 2 and ADR 0039), moved verbatim out of manager.cjs to keep that file under its line budget.
// `stop`, `doRestart` and pause's park all reach it through the manager.

const P = require('./process.cjs');
const PI = require('./pid-identity.cjs'); // ADR 0039
const W = require('./worker.cjs');
const BG = require('./background.cjs');

const BG_STOP_MS = 3000; // the most a graceful stop spends asking Claude Code to stop its open background tasks before it closes stdin

const now = () => Date.now();

function createDoStop({ ctx, writeRow }) {
  return async function doStop(w, mode, timeout_ms, { skipRowWrite = false, treatPidAsDead = false, by = 'unattributed' } = {}) {
    const worker_id = w.id;
    const t0 = now();
    w.stopCalls = (w.stopCalls || 0) + 1; // launchBound compares this across its bind await: a launch a stop overtook is abandoned
    if (w.exitUndecided && w.exitCode !== 0) { await new Promise((r) => (w.undecidedWaiters || (w.undecidedWaiters = [])).push(r)); await w.queue; } // a Codex death whose row waits for its reason (exit.cjs, bounded): it lands first, as a death
    const pid = w.pid;
    const stoppedByBefore = w.stoppedBy;
    w.stopRequested = true;
    // named by the caller's code, never by an argument a model sent (manager.stop; belay-mcp.cjs and control.cjs set it). A stop on a row that is already stopped keeps the earlier stopper, except that
    // a deliberate one (the operator's or the orchestrator's) replaces belay's own close (retire, idle_stop) and writes the row, so it is not lost; belay's own never replaces a human's.
    const ownClose = w.state === 'stopped' && (w.stoppedBy === 'retire' || w.stoppedBy === 'idle_stop');
    const rewrite = ownClose && (by === 'operator' || by === 'orchestrator');
    if (rewrite || (w.state !== 'stopped' && w.state !== 'dead')) w.stoppedBy = by;
    // Already gone, or a parked worker's dead-by-construction pid, never re-checked (fix round #2, :351). A record with no process
    // by construction (a settled death, an adopted terminal row) is gone whatever its pid number answers now: that pid may be reused.
    if (!pid || treatPidAsDead || PI.noProcess(w) || !P.pidAlive(pid)) {
      const stateBefore = w.state;
      W.settleHeld(w, ctx, 'pid-check-on-stop'); await w.queue; // a death the poll still holds settles now
      const state = W.terminalState(w);
      // A Codex worker idle between turns has no process by design: a stop closes it. Its row is written `stopped` (the session stays on the record and in the row, so a restart resumes the thread);
      // a stale record, a parked worker (treatPidAsDead) and a row already `stopped` or `dead` behave as before. A death is never relabelled: `dead` is not `idle`.
      const closeIdle = w.substrate === 'codex' && stateBefore === 'idle' && !skipRowWrite && !treatPidAsDead && state === 'stopped' && by !== 'run_close'; // the run's own close finishes no one: run.end marks the idle row dead (a resumed run revives it), as before
      if (closeIdle) w.settledState = 'stopped'; // a late head follow-up restates settledState: it must not put `idle` back over this row
      // Fix round: `paused` dropped here. 6e-5: `skipRowWrite` (a stale record) writes nothing over it.
      let closedRow = null;
      if (!skipRowWrite && (rewrite || closeIdle || !['stopped', 'dead', 'idle'].includes(w.state))) { try { closedRow = await writeRow(w, state); } catch (e) { if (closeIdle) { w.settledState = 'idle'; w.stopRequested = false; w.stoppedBy = stoppedByBefore; } throw e; } }
      if (closeIdle && !closedRow) { w.settledState = state === 'stopped' ? 'idle' : w.settledState; w.stopRequested = false; w.stoppedBy = stoppedByBefore; } // the store did not take the row: the record says idle again, as the answer does
      if (closeIdle) {
        return { worker_id, pid, exit_code: w.exitCode, exit_signal: w.exitSignal, ms_to_exit: 0, graceful: false, killed: false, session_id: w.sessionId, closed_idle: true, state_before: stateBefore, stopped_by: w.stoppedBy, row: closedRow,
          note: closedRow ? `worker ${worker_id} was idle between turns and had no process by design: it was closed, and its row is now stopped (by ${w.stoppedBy}). Its session is kept, so worker_restart resumes the thread. A lease it holds is not released` : `worker ${worker_id} was idle between turns, but its stopped row was NOT written (the store did not take it); it is still idle` };
      }
      return { worker_id, pid, exit_code: w.exitCode, exit_signal: w.exitSignal, ms_to_exit: 0, graceful: false, killed: false, session_id: w.sessionId, stale: skipRowWrite || undefined,
        // B9: nothing was stopped, because the process was already gone (a parked worker has no process by design, so it is not this).
        ...(treatPidAsDead ? {} : { already_exited: true, state_before: stateBefore, ...(w.launching ? { launch_abandoned: true } : {}), note: `worker ${worker_id} ${w.launching && !pid ? 'had no process yet: its launch in flight is abandoned, and no process will start' : `had already exited${!pid ? ' (it has no process)' : P.pidAlive(pid) ? ` (its process ended; pid ${pid} now belongs to another process)` : ` (pid ${pid} is not running)`}; nothing was stopped`}` }) };
    }
    // Fix round (6f-2): pause.cjs's own step 1b already wrote this row `stopping` — never repeated here.
    const priorState = w.state;
    if (w.state !== 'stopping') await writeRow(w, 'stopping');
    let graceful = false;
    let bgStops = []; let gracefulTimedOutMs = null; let blockedBy = null;
    let killSentAlive = false;
    let killed = false; let refused = null; let notKilled = null; let tree = null; // tree: this stop's own kill, never an earlier life's (w.treeKill)
    // Closing stdin needs a stdin: an adopted worker's pipes belong to the adapter that spawned it,
    // so there is nothing to close and the kill is the only channel left.
    if (mode === 'graceful' && w.substrate === 'claude-code' && w.child) {
      // A worker that holds a background task (a hung shell) may not exit on stdin close, so those tasks are stopped first, as a park does.
      // The whole graceful phase stays within timeout_ms: the background stop comes out of it, and the wait for the exit gets what is left.
      const tb = now();
      bgStops = await BG.stopTasks(w, { boundMs: Math.min(BG_STOP_MS, Math.floor(timeout_ms / 2)) }).catch(() => []);
      const bgMs = now() - tb;
      // The worker may have exited inside that await (its exit settles the record and drops the child): then there is nothing to close
      // and no exit left to wait for, and the receipt is the settled record's.
      if (!w.child) graceful = true;
      else {
        const g = await P.gracefulStop(w.child, Math.max(1, timeout_ms - bgMs));
        graceful = g.graceful; if (!graceful) gracefulTimedOutMs = bgMs + g.ms; // the total spent
      }
    }
    if (!graceful) {
      if (gracefulTimedOutMs != null) blockedBy = BG.runningTasks(w).map((t) => ({ task_id: t.task_id, description: t.description })); // what still held the worker open when the wait ran out
      // The subtree first, then the exact pid as the backstop that produces the exit event (ADR 0011 §2).
      const kr = await PI.killWorker(w); // ADR 0039: `killed` is what the kill did, never what was attempted
      tree = kr.tree; w.treeKill = tree; refused = kr.refused; notKilled = kr.descendants_not_killed; killed = !refused;
      if (w.child) await W.waitExit(w, Math.max(2000, Math.min(timeout_ms, 10000)));
      else {
        const gone = await P.waitProcessGone(pid, w.pidCreated, { timeoutMs: Math.max(2000, Math.min(timeout_ms, 10000)) });
        if (!refused && gone === null) { killSentAlive = true; killed = false; } // the kill was sent and the pid is still there at the deadline
      }
    }
    if (w.child) await W.waitExit(w, 5000);
    if (!graceful && w.child && !refused && !killSentAlive && P.pidAlive(pid)) { killSentAlive = true; killed = false; } // a kill was sent and the child's exit never came: not a stop
    await w.queue;
    // No child means no exit event, so nothing else will write this row: same fix as the finding above.
    // A refusal that proved nothing leaves the process possibly running: no terminal row then (a 'mismatch' or an
    // 'absent' proves the worker is not at that pid, so its terminal row is true).
    const maybeLive = killSentAlive || (refused && refused.kind === 'unverifiable' && P.pidAlive(pid));
    if (!w.child && !maybeLive && w.state !== W.terminalState(w)) await writeRow(w, W.terminalState(w));
    // A refused stop is not a stop: a later death must not be written `stopped`, and the row goes back to the state it had (the receipt carries the refusal), since `stopping` claims a stop is under way.
    if (maybeLive) { w.stopRequested = false; w.stoppedBy = stoppedByBefore; if (priorState !== 'stopping') { try { await ctx.core.worker.write(W.rowOf(w, priorState, ctx)); w.state = priorState; } catch (e) { w.lastError = { where: 'worker.write/stop-refused', code: e && e.code, message: e && e.message }; } } } // writeRow would refuse a settled adopted record's live state
    return {
      worker_id, pid, exit_code: w.exitCode, exit_signal: w.exitSignal,
      ms_to_exit: Math.max(0, (w.exitedAt || now()) - t0), graceful, killed, session_id: w.sessionId, // 0 when the exit came before the stop (an adopted row's old exited_at)
      ...(bgStops.length ? { background_tasks_stopped: bgStops.map((s) => ({ task_id: s.task_id, description: s.description, status_after: s.status_after })) } : {}),
      ...(gracefulTimedOutMs != null ? { graceful_timed_out_ms: gracefulTimedOutMs, ...(blockedBy && blockedBy.length ? { blocked_by: blockedBy } : {}) } : {}),
      ...(maybeLive ? { not_stopped: true, may_be_live: true, row_state: w.state, manual: (refused && refused.manual) || `pid ${pid} may still be running; check it is the worker's process, then end it by hand (belay worker kill ${worker_id})`, note: killSentAlive ? `worker ${worker_id}: the kill was sent but pid ${pid} is still running, so it was NOT stopped; its row is ${w.state}` : `worker ${worker_id}: pid ${pid} could not be proven to be this worker's process, so it was NOT stopped and may still be running; its row is ${w.state}` } : {}),
      tree_kill: tree || null, ...(tree && tree.killed_processes ? { killed_processes: tree.killed_processes } : {}), ...(refused ? { refused: refused.refused, kind: refused.kind, detail: refused.detail } : {}), ...(notKilled ? { descendants_not_killed: notKilled } : {}),
    };
  };
}

module.exports = { createDoStop };
