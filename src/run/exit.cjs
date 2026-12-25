'use strict';
// exit.cjs — build step 6f-2, design items 6 and 9. Split
// out of worker.cjs (to keep it under its own line budget): a worker's death — the terminal state word,
// the settled-state fix a later stop makes, and settle()'s own resolution of the exit/turn/ready waiters —
// kept together because all three reason about the very same moment.

const now = () => Date.now();

// The state settle() writes for a dead worker, computed from derived facts already on the record
// (whether a stop was asked for, the substrate, whether a turn had already ended, the exit code) —
// never from `w.state`, which `writeRow` sets only once the store confirms the write (manager.cjs
// `writeRow`'s comment) and can still be unset when the caller needs the answer now. Called exactly
// once, the first time a worker settles here; `settle` caches the answer on `w.settledState` because
// `stopRequested` and `exitCode` both keep moving afterwards (a late stop, a second death channel's
// fill-in) and recomputing from them later would answer a question about now, not about the death.
function terminalState(w) {
  // build step 6e-4: checked before stopRequested — a park's own doStop call sets that too, but its row
  // is `paused`, never `stopped`.
  if (w.parkRequested) return 'paused';
  // A turn_end parsed but not yet recorded (pendingTurnEnd; turnEnded is set by the queued record, behind earlier row writes) is a turn that ended: a clean Codex exit then is between turns.
  return w.stopRequested ? 'stopped' : w.substrate === 'codex' && (w.turnEnded || w.pendingTurnEnd) && w.exitCode === 0 ? 'idle' : 'dead';
}

// 6e-5 item 2 (review 2, wait.cjs:32): manager.cjs's `stop` turns a parked worker's row 'stopped', but
// settle() fixed `w.settledState` 'paused' at the park's own exit and never revisits it — fixed here so
// `wait` (settledOf, wait.cjs) stops answering 'paused'. Any other state is left exactly as settle() fixed it.
function noteStoppedWhileSettled(w) {
  if (w.settledState === 'paused') {
    w.deathEstablishedBy = `${w.deathEstablishedBy}; stopped by an explicit stop while parked`;
    w.settledState = 'stopped';
  }
}

// design item 6 (worker.cjs:318, 6e-6 review 1 finding 3 and review 2 should-fix): a turn still in the
// pipe beats the exit. Resolves the exit/turn waiters as `exited`, unless a turn_end is still owed.
function resolveExitedWaiters(w, code, signal, establishedBy) {
  if (!w.pendingTurnEnd) {
    for (const r of w.turnWaiters.splice(0)) r({ exited: true, exit_code: code, exit_signal: signal, established_by: establishedBy });
  }
}

// design item 6: bounds the wait for the child's own 'close' event (fired once its stdio streams have
// ended, so any turn_end already in stdout has been parsed and onTurnEnd queued by then) for a child
// whose stdio never closes.
const EXIT_CLOSE_BOUND_MS = 2000;

// A descendant that inherited the worker's stdout or stderr (a background shell, an MCP server) keeps those pipes open after the
// worker is gone, and the adapter that spawned it is long-lived: our ends are dropped once the worker is settled. The survivor
// itself is not touched (nothing may kill it by a bare pid); its later writes to the dropped pipes fail with a broken pipe.
function dropPipes(child) {
  for (const s of [child.stdout, child.stderr, child.stdin]) { try { if (s && !s.destroyed) s.destroy(); } catch { /* closed */ } }
}

// Liveness is derived, never self-reported (invariant 4): this is the exit-event half, and the
// manager's 1,000 ms pid poll is the other. Whichever gets there first calls settle().
function settle(w, code, signal, establishedBy, ctx) {
  // Death can be established by a pid check before the child `exit` event delivers the exit code,
  // and a row that says dead with no code is a weaker receipt than the one the OS is about to
  // offer. So a later channel that does carry a code fills in what the earlier one could not know,
  // names both channels, and rewrites the row (invariant 4: each rung names what established it).
  if (w.settled) {
    if (w.exitCode == null && w.exitSignal == null && (code != null || signal != null)) {
      w.exitCode = code;
      w.exitSignal = signal;
      require('./cost-carry.cjs').noteExit(w); // the code arrived late: a clean exit saved the session total
      w.deathEstablishedBy = w.deathEstablishedBy + '+' + establishedBy;
      // Fix round, should-fix finding: `w.settledState`, fixed at the first settle() call, not `w.state`
      // (which a queued write behind this one can still leave 'stopping'/'paused' racing settle's own).
      // Guarded: a row someone else wrote since this record's last (an operator's forget) is never restated over.
      lifeWrite(w, ctx, w.settledState, 'worker.write/exit-code', { guard: true, fillIn: true });
    }
    return;
  }
  // A death the pid poll saw first and held for this event happened then, not now.
  w.exitedAt = w.pidGoneAt != null && w.pidGonePid === w.pid ? w.pidGoneAt : now();
  w.exitCode = code;
  w.exitSignal = signal;
  require('./cost-carry.cjs').noteExit(w); // a clean exit saved the session total (cost-carry.cjs)
  w.settled = true; if (w.watch) require('./researcher-watch.cjs').ended(w); // no command of a researcher runs past its process
  const child = w.child; // captured before clearing: the deferred close listener below still needs it
  // fix round (verifier failure 1, manager.test.cjs regression): named so worker.cjs's own exit handler
  // can still recognise this same child's later 'exit' event as this record's once `w.child` reads null
  // below — otherwise a pid-poll settle here (code/signal still unknown) leaves no channel able to fill
  // the real exit code in when the OS event for this same, single child finally arrives.
  w.settledChild = child;
  w.child = null;
  w.deathEstablishedBy = establishedBy;
  const state = terminalState(w);
  w.settledState = state; // fixed now; the fill-in branch above must not recompute or move this
  // design item 6, widened by build step 6i design item 7b (C11): any channel that finds the child still
  // attached races a turn still in the pipe — pid-poll settles a live-pid-gone record whose 'exit' event
  // has not fired yet, exactly the same race an exit-event can lose to a late-arriving result. Only an
  // adopted record (no live child either way) resolves at once, exactly as before.
  if (child) {
    let done = false;
    // build step 6i-2 design item 5 (R6): a relaunch since this exact settle invalidates this wait —
    // `w.settledChild` (set to `child` just above, reset to null by worker.cjs's `attach` on the next
    // launch) names the launch this close-wait was armed for; a record no test ever relaunches keeps it
    // unchanged, so this resolves exactly as before.
    const stillCurrent = () => w.settledChild === child;
    const timer = setTimeout(() => { setImmediate(() => dropPipes(child)); /* after a poll phase, so a read already pending is ingested first */ if (!done) { done = true; if (stillCurrent()) resolveExitedWaiters(w, code, signal, establishedBy); } }, EXIT_CLOSE_BOUND_MS);
    if (timer.unref) timer.unref();
    child.once('close', () => { dropPipes(child); if (done) return; done = true; clearTimeout(timer); if (stillCurrent()) resolveExitedWaiters(w, code, signal, establishedBy); });
  } else {
    resolveExitedWaiters(w, code, signal, establishedBy);
  }
  for (const r of w.exitWaiters.splice(0)) r({ code, signal, at: w.exitedAt, established_by: establishedBy });
  for (const r of w.readyWaiters.splice(0)) r(null);
  if (w.deferDead && w.launches > w.deferFrom && state === 'dead' && !w.readyAt) { w.deadDeferred = true; return; } // a failed resume that a second launch replaces (resume-fallback.cjs): not a death, no row, no wake. A process that reached ready is never replaced, so its death is written now
  // Until the decision no restater (write-row.cjs) writes a row and no death is announced (`w.exitUndecided`). It is taken at the child's close, which the
  // bound timer above forces by dropping the pipes; a backstop of one more bound covers a close that never comes. So a turn_end delivered late still finds it open.
  // A clean Codex exit handled before its stdout's turn_end was parsed (no pendingTurnEnd yet) is decided once the child's streams have closed, when that turn_end has been
  // parsed: a turn that ended is between turns (idle), a process that never ended one is dead. The close is bounded like the waiters' above.
  // The same for an exit with an error code: the turn.failed that says why (turn-error.cjs) can still be in the pipe, and the death's row and wake are to carry it. A start that belay is ending has no such line to wait for.
  if (child && state === 'dead' && w.substrate === 'codex' && code != null && !w.turnEnded && !w.pendingTurnEnd && !(code !== 0 && (w.turnError || w.launchFailed))) {
    let wrote = false;
    w.exitUndecided = true;
    const decide = () => {
      if (wrote) return; wrote = true; clearTimeout(t2); clearTimeout(t3);
      try {
        if (w.settledChild !== child) return;
        w.exitUndecided = false; const st = code === 0 ? terminalState(w) : 'dead'; /* an error code was a death when it was settled: only its row waited, and a stop asked for since does not relabel it (do-stop.cjs) */ w.settledState = st; lifeWrite(w, ctx, st, 'worker.write/exit');
      } finally { for (const r of (w.undecidedWaiters || []).splice(0)) r(); } // awaitSettled waits for this (worker-waits.cjs); it runs by the close or the two bounds above
    };
    let t3 = null;
    const t2 = setTimeout(() => { t3 = setTimeout(decide, EXIT_CLOSE_BOUND_MS); if (t3.unref) t3.unref(); }, EXIT_CLOSE_BOUND_MS); if (t2.unref) t2.unref();
    child.once('close', decide);
    return;
  }
  lifeWrite(w, ctx, state, 'worker.write/exit');
}

// A terminal row belongs to the life that ended. Queued behind other writes, it can still be waiting when a restart has launched
// the next life (`w.launches` moved, manager.cjs launchNow): written then, it would record the new life as dead, and the wake would
// announce a death that did not happen. It is dropped and named on the record instead. The restart drains the queue before it
// launches (manager.cjs doRestart), so the previous life's row normally lands first and this is the backstop. A Codex turn's
// message launches the next process without draining (one process per turn, message.cjs), so there the drop is the rule: its exit
// facts are kept as `w.droppedRow` and `status` carries them unless they are the routine row (wait-facts.cjs).
function lifeWrite(w, ctx, state, where, opts) {
  const launches = w.launches;
  const facts = { state, exit_code: w.exitCode, exit_signal: w.exitSignal, established_by: w.deathEstablishedBy };
  w.queue = w.queue.then(() => {
    if (w.launches !== launches) {
      w.lastError = { where, state, dropped: 'a relaunch began before this row of the previous life was written' };
      w.droppedRow = { ...facts, launch: w.launches };
      return null;
    }
    return ctx.writeRow(w, state, opts);
  }).catch((e) => {
    w.lastError = { where, code: e && e.code, message: e && e.message };
  });
}

// 6i-2 fix round (item 5, the bound-timer half): exported so its own test (h15b, park-6.test.cjs) waits
// the real bound rather than a hand-copied guess of it.
module.exports = { dropPipes, terminalState, noteStoppedWhileSettled, settle, EXIT_CLOSE_BOUND_MS };
