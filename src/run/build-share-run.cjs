'use strict';
// build-share-run.cjs — the run side of a build `share` label (core/build-share.cjs): which task of a pass spawns the label's builder, how a later task is handed to it, and what
// a builder that cannot take a task says. The first task of a label spawns the builder (the plan's build step, the spawn path as any build spawn); each other task of the label is
// built as a named builder's task is: its own tree cut, the builder handed that tree in turn (policy-steps-run.cjs build, namedReady), waiting while the builder holds another.
// A builder that died is brought back once on its session (policy-rounds-run.cjs readyWorker); a fresh one is never started in its place, since it would not be the label's.

const BS = require('../core/build-share.cjs');
const NO_SPAWN = /the plan has no build spawn to start another/;
const WAY_ON = "; to go on, amend this task's plan to a build spawn without share (a builder of its own), or name a worker with build: { worker }";

// Where a build candidate of a pass goes: 'push' (listed as it is, or as a hand to the label's builder), 'skip' (the label's builder is being spawned by another task, or another task
// of this pass is elected to spawn it) or 'replaced' (a task with a lower trigger seq took the elected one's place in `out`, and its slot). `st`: the pass's { spawning, shares }.
// A claimed or halted task (`spent`) is never elected: it would not be taken, and the label would be stranded behind it.
function place(cand, plan, { spent, steps, st, out }) {
  const label = BS.labelOf(plan);
  if (!label) return 'push';
  const lw = (st.shares || (st.shares = BS.fromSteps(steps))).get(label);
  if (lw) {
    if (lw.outcome === 'started') { st.waitOn = require('./builder-wait.cjs').spawnerOf(steps, label); return spent ? 'push' : 'skip'; }
    Object.assign(cand, { build: { worker: lw.worker, share: label }, worker: lw.worker });
    return 'push';
  }
  if (spent) return 'push';
  const prev = st.spawning.get(label);
  if (prev && prev.trigger.seq < cand.trigger.seq) { st.waitOn = prev.task_id; return 'skip'; }
  st.spawning.set(label, cand);
  if (!prev) return 'push';
  if (prev.capped) cand.capped = true;
  out[out.indexOf(prev)] = cand;
  st.replaced = prev;
  return 'replaced';
}

// The reason a spawning claim is stale: the label has a builder since the claim, so the task is handed to it instead. null otherwise.
const staleSpawn = (c, same) => (c.step === 'build' && c.build && c.build.spawn && c.build.share && same.build && !same.build.spawn ? `E_NOT_NOW: the label ${c.build.share} has a builder since the claim; the claim is reopened and the step retaken to hand the task to it` : null);

// A named-path outcome of a shared builder, with the way on in a refusal.
const worded = (out, c) => (out && out.outcome === 'exception' && c.build && c.build.share ? { ...out, error: `${out.error.replace(NO_SPAWN, 'a shared builder is not replaced by a fresh one, which would not be that label builder')}${WAY_ON}` } : out);

module.exports = { place, staleSpawn, worded };
