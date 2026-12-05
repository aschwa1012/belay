'use strict';
// made-review-run.cjs — the review step on a review task the orchestrator made with a `review` step of its own (made-review.cjs). The task exists: nothing is
// created. Once every task it covers is done the step gives it to the named worker, or to a reviewer belay spawns, through the same hand-over as the plan's review
// of one work (policy-steps-run.cjs deliver): the same waiting for a busy worker, the same revival of one belay stopped, the same refusals. A share label's reviewer
// is the one the label's first review step spawned (review-share-run.cjs).

const S = () => require('./policy-steps-run.cjs');

async function run(c, env) {
  const { exception, namedReady, deliver, reviewTree, paused } = S();
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const R = tasks.find((t) => t.id === c.task_id);
  if (!R || R.state === 'cancelled') return { outcome: 'skipped', error: `${c.task_id} is gone or cancelled` };
  if (R.lease && R.lease.id) return { outcome: 'superseded', row_ref: `lease:${R.lease.id}` }; // the orchestrator assigned it first
  if (R.state !== 'open' || R.lease || R.handoff != null) return { outcome: 'skipped', error: `${c.task_id} is no longer open and unassigned` };
  const open = c.cover.filter((d) => { const w = tasks.find((t) => t.id === d); return !w || w.state !== 'done'; });
  if (open.length) return { outcome: 'skipped', error: `E_NOT_NOW: ${open.join(', ')} ${open.length === 1 ? 'is' : 'are'} not done; the claim is reopened and the step retaken once ${open.length === 1 ? 'it is' : 'they are'}` };
  const spawn = c.review && c.review.spawn ? c.review.spawn : null;
  let tree = null;
  if (spawn) {
    if (!env.spawn) return exception('the review task names a spawned reviewer and this run has no spawn path');
    tree = await reviewTree(env, { task_id: c.tree_task });
    if (!tree) return exception(`none of the tasks ${c.task_id} judges has a belay worktree for a reviewer to review (${c.cover.join(', ')}), so nothing was spawned: name a worker with review: { worker } instead`);
  } else {
    const out = c.review && c.review.share ? await require('./review-share-run.cjs').ready(c, env, c.worker, c.tree_task) : await namedReady(c, env, c.worker, c.tree_task, 'refuter', 'reviewer');
    if (out) return out;
  }
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return paused('the run is paused');
  return deliver(c, env, R, `task:${R.id}`, { spawn, tree, reviewer: c.worker });
}

module.exports = { run };
