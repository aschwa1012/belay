'use strict';
// orchestrator-git-wait.cjs - a run that ends on its own (the idle close, a silent turn's close, the run's time bound) lets a git call of
// belay's that is still running finish before the orchestrator's stdin is closed, so the process that follows does not end under it. The
// store owner is this process (a run refuses to start otherwise), so the calls made through src/core/git.cjs run() are listed in
// src/core/git-inflight.cjs: merges, worktree adds and removes, branch deletes, update-ref and the reads made through run(); the copy of node_modules into a new tree is listed too. Git that belay
// runs through its command runner (evaluation and review reads, the merge-tree check inside a merge, note and commit-message reads) and git on the adapter side
// are not listed and not waited for. Each listed call is bounded by the timeout it was started with, and runCommand stops that exact
// pid when it passes, so this wait has no bound of its own. Only the process running now is waited for, not the remaining steps of its
// merge; one that starts later is not waited for. A user's end (`belay stop`, Ctrl+C) or the time bound cuts the wait (`cut`).
const IN = require('../core/git-inflight.cjs');

// `state`: the orchestrator's (its `endedBy` is read and extended). -> resolves once the calls running now have finished or the wait was cut.
async function waitForGit(state, reason) {
  const entries = IN.snapshot();
  if (!entries.length) return;
  const t = Date.now();
  state.gitWaiting = reason;
  state.endedBy = `${reason}; waiting for a git call to finish (${IN.nameOf(entries)})`; // visible while it waits; nothing is written to the orchestrator
  await IN.settled(entries);
  if (state.gitWaiting == null) return; // cut meanwhile: the record already names why
  state.gitWaiting = null;
  state.endedBy = `${reason}; waited ${Date.now() - t} ms for a git call to finish (${IN.nameOf(entries)})`;
}

// A second close arrived while the wait was on: the record names it.
function cut(state, reason) {
  if (state.gitWaiting == null) return;
  state.endedBy = `${state.gitWaiting}; the wait for a git call was cut: ${reason}`;
  state.gitWaiting = null;
}

module.exports = { waitForGit, cut };
