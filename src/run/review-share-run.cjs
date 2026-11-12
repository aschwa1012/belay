'use strict';
// review-share-run.cjs — a review step handed to the reviewer a `share` label already has (review-share.cjs): is it ready to take the review? Only the worker is
// named; the review is its own task with its own verdict, and the reviewer takes them one at a time. A reviewer busy with another review is waited for with no
// time bound, as a named worker is (policy-steps-run.cjs busyOutcome). One that is dead, or that belay itself stopped (retire or the idle close), is brought back on
// its session exactly as a fix round brings back its builder (policy-rounds-run.cjs readyWorker: the same guards, the same one restart a step). A stop by the operator
// or the orchestrator, a kill, and a restart that fails (or has no tree to restart into) are exceptions. A fresh reviewer is never started in its place: it would not
// be the label's. Every exception ends with the way on. -> null when the reviewer can take the review, else the step's end.

const S = () => require('./policy-steps-run.cjs');
const NO_SPAWN = /the plan has no review spawn to start another/;
const WAY_ON = '; to go on, amend this task\'s plan to a review spawn without share (a reviewer of its own), or name a worker with review: { worker }';

async function ready(c, env, id, treeTask) {
  const out = await S().namedReady(c, env, id, treeTask, 'refuter', 'reviewer'); // a starting reviewer is waited for, a refusal comes before a revive, a busy one queues
  if (!out || out.outcome !== 'exception') return out;
  return { ...out, error: `${out.error.replace(NO_SPAWN, 'a shared reviewer is not replaced by a fresh one, which would not be that label reviewer')}${WAY_ON}` };
}

module.exports = { ready };
