'use strict';
// policy-steps-run.cjs — what each v1 policy step does once its claim is written (ADR 0072 decision 1): fix (to the builder), re_review
// (to the refuter) and integrate (on a hold). Each step is existing core calls, made through the stamped view the executor hands in
// (`env.core`, core.harness().policyAs(seq)) and `env.assign` (the adapter's task_assign over that same view), so the core applies its
// own checks and refusals and stamps every row the step writes. A step returns the outcome its claim is finished with and never throws a
// result away:
//   { outcome: 'done', row_ref }        the step wrote that row
//   { outcome: 'superseded', row_ref }  the orchestrator got there first; the row that stands (decision 2, 0072 Q1)
//   { outcome: 'skipped', error }       the fact the step was claimed for no longer holds; nothing was written
//   { outcome: 'exception', error, row_ref? }  a refusal, a worker that cannot take the task, a failed hand-over: not retried (decision 6)
// Nothing here reads a message. The named worker is the id the store recorded on a hand-back (`handoff.by`), checked live and idle.

const LIVE = new Set(['starting', 'running', 'idle']);
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 800)}`;
const exception = (error, row_ref) => ({ outcome: 'exception', error, ...(row_ref ? { row_ref } : {}) });

// Why the named worker cannot take a task now: { text: null } when it can; `busy` is set when the only reason is a lease it holds on another task
// (a live worker that will free); no id recorded, no live row, or a stopped or dead worker is a reason that does not pass by itself.
async function availability(env, id, role) {
  if (!id) return { text: `no ${role} is recorded for this task`, busy: null };
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const w = ws.find((x) => x.id === id);
  if (!w) return { text: `${role} ${id} has no worker row`, busy: null };
  if (!LIVE.has(w.state) || (w.pid_alive === false && w.substrate !== 'codex')) return { text: `${role} ${id} is ${w.state}${w.pid_alive === false ? ' and its pid is gone' : ''}`, busy: null };
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const busy = tasks.find((t) => t.lease && t.lease.holder === id && !t.lease.expired && t.state !== 'done' && t.state !== 'cancelled');
  return busy ? { text: `${role} ${id} is busy with task ${busy.id}`, busy: { task_id: busy.id, dir: typeof w.worktree === 'string' ? w.worktree : null } } : { text: null, busy: null };
}
const unavailable = async (env, id, role) => (await availability(env, id, role)).text;

// A named worker that is only busy with another task is waited for, not given up on (a build waits for a slot the same way): the step is skipped
// E_NOT_NOW, its claim is reopened and the step retaken once the worker is free. The text says what it waits for and since when; past WAIT_BUSY_MAX_MS
// (longer than the 45 minutes the plan gives a reviewer to answer, so a review in progress ends first) the executor passes waitExceeded and the step is
// one exception, the orchestrator's wake. A stopped, dead or gone worker is an exception at once.
const WAIT_BUSY_MAX_MS = 60 * 60 * 1000;
// A round (a fix, a re-review, a merge fix) whose worker was re-tasked waits this long, not an hour, and then raises one exception that names the busy worker and what
// to do. No other worker takes its place on this path: a worker's directory is fixed at spawn, so the busy one is working in the work's tree and a second would share it.
const ROUND_BUSY_WAIT_MS = 5 * 60 * 1000;
const isRoundStep = (step) => step !== 'build' && step !== 'review';
const WAIT_RE = /^E_NOT_NOW: waiting for /;
// The call that gives a round to another worker, by step, with the tool and argument names of the orchestrator's listing (fix_from_review: review_id; task_assign: task_id, worker_id;
// task_create: repairs, tree_of, depends_on, acceptance.verdict). The fix, re-review and merge-fix steps make their task only after a worker is ready, so none exists yet.
const mergeFixCall = (c) => `task_create the fix (repairs ${c.task_id}, tree_of ${c.conflict_task || c.task_id}) and task_assign it`;
const REMEDY = {
  fix: (c) => `make the fix with fix_from_review (review_id ${c.review_id || 'of the refuted review'}) and task_assign it`,
  re_review: () => 'create the review (task_create, acceptance verdict true, depends_on the fix) and task_assign it',
  fix_conflict: (c) => mergeFixCall(c),
  fix_checks: (c) => mergeFixCall(c),
  fix_commit: (c) => mergeFixCall(c), // W is done: a new fix task, not W again
};
const remedyFor = (c) => (REMEDY[c.step] ? REMEDY[c.step](c) : `task_assign task ${c.task_id}`); // fix_eval, fix_run, fix_commit, reask: the same task is assigned again
function busyOutcome(c, id, role, busy) {
  if (c.waitExceeded) {
    const mins = Math.round((isRoundStep(c.step) ? ROUND_BUSY_WAIT_MS : WAIT_BUSY_MAX_MS) / 60000);
    // The first words are what the 221-byte wake keeps (cause and worker); the rest is read in the step's row (error) in the step log, and its digest line.
    return exception(isRoundStep(c.step)
      ? `${role} ${id} is busy with task ${busy.task_id} for ${mins} min and the ${c.step} for ${c.task_id} waits. ${id} runs in ${busy.dir || 'its own tree'}, and another worker put there while it lives would be a second writer, so belay starts none. Wait, or stop ${id} (worker_stop) and ${remedyFor(c)}`
      : `${role} ${id} is still busy with task ${busy.task_id} after ${mins} minutes of waiting; the plan stops waiting. Assign task ${c.task_id} to another worker, amend its plan, or wait`);
  }
  return { outcome: 'skipped', error: `E_NOT_NOW: waiting for ${role} ${id}, busy with task ${busy.task_id} (since ${c.waitSince || Date.now()}); the claim is reopened and the step retaken once it is free` };
}
async function unavailableOutcome(c, env, id, role) {
  const a = await availability(env, id, role);
  if (!a.text) return null;
  return a.busy ? busyOutcome(c, id, role, a.busy) : exception(a.text);
}

// The assignment and the worker told of it: the outcome the step ends with. A throw keeps the row the step already wrote (invariant 5).
async function handOver(env, args, ref, pausedOk = false) {
  let a;
  try { a = await env.assign(args); } catch (e) { if (pausedOk && e && e.code === 'E_PAUSED') return paused(`the run was paused as review task ${args.task_id} was assigned; it stands unassigned and the retake assigns it`); return exception(`the task could not be assigned: ${errText(e)}`, ref); }
  if (a && a.existing === true) return a.superseded === true && a.new_lease ? { outcome: 'superseded', row_ref: `lease:${a.new_lease.id}` } : { outcome: 'done', row_ref: ref };
  const d = a && a.delivered;
  if (d && d.sent !== true && d.queued !== true) return exception(`assigned, but the worker was not told: ${d.reason || d.error || 'no reason'}`, ref);
  return { outcome: 'done', row_ref: ref };
}
async function fix(c, env) {
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur.review || cur.review.state !== 'refuted' || cur.review.review_id !== c.review_id) return { outcome: 'skipped', error: `the review of ${c.task_id} is no longer ${c.review_id} refuted` };
  const b = await require('./policy-rounds-run.cjs').readyWorker(c, env, c.task_id, 'builder'); // a builder already dead is brought back (policy-rounds-run.cjs)
  if (b.res) return b.res;
  const made = await env.core.task.fixFromReview({ review_id: c.review_id });
  const ref = `task:${made.id}`;
  if (made.existing === true) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref }; // a fix already answers the review: it stands, and is not assigned again
  if (made.fix_notice) return exception(`fix_notice: ${made.fix_notice}`, ref); // past max_fix_rounds: the fix stays unassigned, the orchestrator decides
  return require('./policy-rounds-run.cjs').giveTask(c, env, b, { taskId: made.id, ref, written: true }); // the claim names the worker that took the fix
}

async function reReview(c, env) {
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const fixRow = tasks.find((t) => t.id === c.fix_id);
  const there = tasks.find((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(c.fix_id));
  if (there) return { outcome: 'superseded', row_ref: `task:${there.id}` }; // the orchestrator made the review first
  if (!fixRow || fixRow.state !== 'done') return { outcome: 'skipped', error: `fix ${c.fix_id} is no longer done` };
  const b = await require('./policy-rounds-run.cjs').readyWorker(c, env, c.task_id, 'refuter'); // a refuter already dead is brought back, or a fresh reviewer of review.spawn
  if (b.res) return b.res;
  const refuted = tasks.find((t) => t.id === c.review_id);
  const prompt = b.fresh ? await require('./fresh-reviewer.cjs').promptFor(env.core, { spec: `You refuted it in ${c.review_id};` }) : null; // a reviewer who did not refute it is told who did, and what was found
  const made = await env.core.task.create({
    spec: `Re-review ${c.task_id} after fix ${c.fix_id}. You refuted it in ${c.review_id}; judge whether the fix answers your findings.${refuted && refuted.spec ? `\n\n${refuted.spec}` : ''}`,
    acceptance: { verdict: true }, depends_on: [c.fix_id], ...(fixRow.memory_queries && fixRow.memory_queries.length ? { memory_queries: fixRow.memory_queries } : {}),
  });
  const ref = `task:${made.id}`;
  if (made.existing === true) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref }; // a review of the fix stands: it is not assigned again
  return require('./policy-rounds-run.cjs').giveTask(c, env, b, { taskId: made.id, ref, prompt, written: true });
}

// review: a done work with nothing reviewing it gets the verdict task, handed to the plan's worker (`review.worker`, live and idle) or to a
// worker belay spawns with the plan's agent_type (`review.spawn`) through the run manager's own spawn (invariant 1). The spawn takes the task in its
// first message, so no second message follows, and it assigns through the step's stamped view, so the lease carries the claim's stamp. The tree the
// reviewer starts in is the work's own belay worktree, found before anything is written: a work without one writes nothing and is an exception.
async function reviewTree(env, c) {
  const w = (await env.core.task.get({ task_id: c.task_id })).worktree;
  return w && w.path && !w.removed_at ? w.path : null;
}
// A pause is not a failure: the step is skipped with E_PAUSED, which policy.claim reopens at the resume (nothing is assigned or launched).
const paused = (why) => ({ outcome: 'skipped', error: `E_PAUSED: ${why}; the claim is reopened and the step retaken after the resume` });
// A review "left over" by a paused try of this step: a policy-made review task that never got a lease, was never evaluated and handed nothing back. A
// review that was refuted or held (results), handed back (handoff) or done is a verdict that stands, never a task to hand over again.
const leftOver = (t) => !!t && t.policy_made === true && !t.lease && t.results == null && t.handoff == null && t.state !== 'done' && t.state !== 'cancelled';
async function review(c, env) {
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const reviews = tasks.filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(c.task_id));
  const left = reviews.find((t) => leftOver(t)); // a review an earlier try of this step made and a pause kept from being handed over
  const there = left ? null : reviews[0];
  if (there) return { outcome: 'superseded', row_ref: `task:${there.id}` }; // the orchestrator made the review first
  const work = tasks.find((t) => t.id === c.task_id);
  if (!work || work.state !== 'done') return { outcome: 'skipped', error: `${c.task_id} is no longer done` };
  const spawn = c.review && c.review.spawn ? c.review.spawn : null;
  let tree = null;
  if (spawn) {
    if (!env.spawn) return exception('the plan spawns its reviewer and this run has no spawn path');
    tree = await reviewTree(env, c);
    if (!tree) return exception(`the work ${c.task_id} has no belay worktree to start a reviewer in, so nothing was spawned`);
  } else {
    const out = await unavailableOutcome(c, env, c.worker, 'reviewer');
    if (out) return out;
  }
  // The pause gate comes before the first write: a refusal writes nothing, and the claim is reopened at the resume.
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return paused('the run is paused');
  const made = left || await env.core.task.create({
    spec: `Review ${c.task_id}: judge whether its work meets its acceptance.${work.spec ? `

${work.spec}` : ''}`,
    acceptance: { verdict: true }, depends_on: [c.task_id], ...(work.memory_queries && work.memory_queries.length ? { memory_queries: work.memory_queries } : {}), // the work's search lines
  });
  const ref = `task:${made.id}`;
  if (made !== left && made.existing === true) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref }; // a review of the work stands: it is not assigned or spawned for again
  if (!spawn) return handOver(env, { task_id: made.id, worker_id: c.worker }, ref, true); // a pause between the gate above and this assignment is a retake, as it is for a spawn
  let row;
  try { row = await env.spawn({ substrate: 'claude-code', worktree: tree, task_id: made.id, agent_type: spawn.agent_type, worker_id: c.worker }); } catch (e) { if (e && e.code === 'E_PAUSED') return paused(`the run was paused as the reviewer was spawned; review task ${made.id} stands unassigned and the retake assigns it`); return exception(`the reviewer could not be spawned: ${errText(e)}${c.review.spawn.worker_id ? `; the plan names spawn.worker_id ${c.review.spawn.worker_id}, and a reviewer shared by several works is review: { worker: <id> }, not a spawn` : ''}`, ref); }
  const held = ((await env.core.task.get({ task_id: made.id })) || {}).lease;
  if (!held || held.holder !== (row && row.id)) return exception(`spawned ${row && row.id}, but it holds no lease on ${made.id}`, ref);
  return { outcome: 'done', row_ref: ref };
}

// build: an open work task, its dependencies done, is given to the plan's worker (live and idle) or to a coder belay spawns with the plan's
// agent_type, through the same spawn path the review step uses. The spawn starts in the task's own belay worktree; a task without one writes
// nothing and is an exception naming why (E8), so the orchestrator creates the tree or assigns the task itself. A pause is a retake.
async function build(c, env) {
  const t = await env.core.task.get({ task_id: c.task_id });
  if (!t || t.state !== 'open' || t.lease) return { outcome: 'skipped', error: `${c.task_id} is no longer open and unassigned` };
  const spawn = c.build && c.build.spawn ? c.build.spawn : null;
  let tree = null;
  if (spawn) {
    if (!env.spawn) return exception('the plan spawns its builder and this run has no spawn path');
    tree = await reviewTree(env, c);
    // A task with no tree gets one now: cut from the run's branch when it depends on merged work (so the dependencies are in it), else from HEAD.
    if (!tree && env.core.task.worktreeCreate) {
      try { const made = await env.core.task.worktreeCreate({ task_id: c.task_id, ...(c.from_run && env.runId ? { base: `belay/integrate/${env.runId}` } : {}) }); tree = made && made.worktree && made.worktree.path; } catch (e) { return exception(`task ${c.task_id} has no belay worktree and one could not be made: ${errText(e)}`); }
    }
    if (!tree) return exception(`task ${c.task_id} has no belay worktree to start a builder in, so nothing was spawned: create it with worktree: true, or assign it yourself`);
  } else {
    const out = await unavailableOutcome(c, env, c.worker, 'builder');
    if (out) return out;
  }
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return paused('the run is paused');
  const leaseRef = async () => { const l = ((await env.core.task.get({ task_id: c.task_id })) || {}).lease; return l && l.id ? `lease:${l.id}` : `task:${c.task_id}`; }; // the row the step wrote is the lease
  if (!spawn) { const r = await handOver(env, { task_id: c.task_id, worker_id: c.worker }, `task:${c.task_id}`, true); if (r.outcome === 'done') r.row_ref = await leaseRef(); return r; }
  let row;
  try { row = await env.spawn({ substrate: spawn.substrate || 'claude-code', worktree: tree, task_id: c.task_id, agent_type: spawn.agent_type, worker_id: c.worker }); } catch (e) { if (e && e.code === 'E_PAUSED') return paused(`the run was paused as the builder was spawned; task ${c.task_id} stands unassigned and the retake assigns it`); return exception(`the builder could not be spawned: ${errText(e)}`); }
  const held = ((await env.core.task.get({ task_id: c.task_id })) || {}).lease;
  if (!held || held.holder !== (row && row.id)) return exception(`spawned ${row && row.id}, but it holds no lease on ${c.task_id}`);
  return { outcome: 'done', row_ref: `lease:${held.id}` };
}

// The run manager's spawn made over a step's stamped view: the task the spawn assigns is assigned under the claim.
const spawnFor = (manager) => (stepCore) => (args) => manager.spawn({ ...args, assignCore: stepCore });

// A policy merge names the work unit and nothing else: it goes to the run's own integration branch, never forced or approved.
async function integrate(c, env) {
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (cur.state !== 'done' || !cur.review || cur.review.state !== 'holds' || (cur.integration && cur.integration.state === 'merged' && !c.retry)) return { outcome: 'skipped', error: `${c.task_id} is no longer a done, held, unmerged task` };
  let row;
  try { row = await env.core.integration.merge({ task_ids: c.task_ids }); } catch (e) {
    // A merge into the run's branch is running (a caller's integrate, or a step of another pass): never a second one. The claim is reopened and the step retaken.
    if (e && e.code === 'E_BUSY' && e.detail && (e.detail.running_integration || /^integrate:/.test(String(e.detail.key || '')))) return { outcome: 'skipped', error: `E_NOT_NOW: integration ${(e.detail && e.detail.running_integration) || 'into the run branch'} is already running; the claim is reopened and the step retaken once it ends` };
    throw e;
  }
  const ref = `integration:${row.id}`;
  if (row.existing === true) return { outcome: row.superseded === true ? 'superseded' : 'done', row_ref: ref };
  if (row.state === 'failed') return exception(`integration ${row.id} failed${row.error ? `: ${String(row.error.message || row.error).slice(0, 200)}` : ''}`, ref);
  if (row.state === 'conflict') return { outcome: 'done', row_ref: ref }; // a conflict is a finished step: the row carries passed:false too, but only E3 wakes for it
  if (row.passed === false) return c.fixable ? { outcome: 'done', row_ref: ref } : exception(`integration ${row.id} checks failed`, ref); // fixable: the plan's fix step takes the failed checks as a round (policy-rounds.cjs)
  return { outcome: 'done', row_ref: ref }; // a conflict is a finished step too: the integration row says so and the exception wake carries it
}

// follow_up: a held review's should-fix findings become a follow-up task (ADR 0064: its own tree from the judged head, counted against
// max_follow_ups, never a fix round). The step makes it and assigns nothing: a worker's directory is fixed at spawn, so the builder of the
// work cannot take a task in another tree. The follow-up is written by the step, so it takes the work's plan, and the plan's build step
// dispatches it like any open task (a coder spawned in its tree). A refusal (the cap reached since the claim) is an exception that halts the work.
async function followUp(c, env) {
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur.review || cur.review.state !== 'holds' || cur.review.review_id !== c.review_id) return { outcome: 'skipped', error: `the review of ${c.task_id} is no longer ${c.review_id} holding` };
  const made = await env.core.task.fixFromReview({ review_id: c.review_id, follow_up: true });
  const ref = `task:${made.id}`;
  if (made.existing === true) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref };
  return { outcome: 'done', row_ref: ref };
}

const RUNNERS = { build, review, fix, re_review: reReview, integrate, follow_up: followUp, relaunch: (c, env) => require('./policy-relaunch.cjs').run(c, env), restart_silent: (c, env) => require('./policy-silent.cjs').run(c, env) };

async function run(c, env) {
  const f = RUNNERS[c.step] || require('./policy-rounds-run.cjs').RUNNERS[c.step];
  if (!f) return { outcome: 'skipped', error: `step ${c.step} is not one 0.4.0 takes` };
  try { return await f(c, env); } catch (e) { return exception(errText(e)); }
}

module.exports = { run, unavailable, availability, busyOutcome, WAIT_RE, WAIT_BUSY_MAX_MS, ROUND_BUSY_WAIT_MS, isRoundStep, handOver, exception, errText, spawnFor, leftOver, RUNNERS };
