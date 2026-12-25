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

const NB = require('./review-neighbours.cjs'); // the other work of the run, named in a review the plan makes
const FUP = require('./policy-follow-up.cjs'); // a same-tree follow-up: who raised its findings, and the review text that names the commit it starts from
const { holdsLease } = require('./lease-reads.cjs');
const SG = require('./shutdown-gate.cjs'); // a start refused because the adapter is shutting down is a skip the next session retakes, as a pause is
const LIVE = new Set(['starting', 'running', 'idle']);
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 800)}`;
const exception = (error, row_ref) => ({ outcome: 'exception', error, ...(row_ref ? { row_ref } : {}) });

// Why the named worker cannot take a task now: { text: null } when it can; `busy` is set when the only reason is a lease it holds on another task
// (a live worker that will free); no id recorded, no live row, or a stopped or dead worker is a reason that does not pass by itself.
async function availability(env, id, role) {
  const recheck = env.recheckTasks; env.recheckTasks = null;
  if (!id) return { text: `no ${role} is recorded for this task`, busy: null };
  const ws = ((await env.core.worker.list({})) || {}).workers || [];
  const w = ws.find((x) => x.id === id);
  if (!w) return { text: `${role} ${id} has no worker row`, busy: null };
  // A worker paused (by the operator, a run pause or the orchestrator: its row is `paused`, parked with no process) is waited for like a busy one: the pause is
  // someone's decision, and the step is taken after the resume. It is never a reason to give the worker's task, or this step, to another worker.
  if (w.state === 'paused') {
    const tasksP = ((await env.core.task.list({})) || {}).tasks || [];
    const held = tasksP.find((t) => t.lease && t.lease.holder === id && !t.lease.expired && t.state !== 'done' && t.state !== 'cancelled');
    const by = typeof w.paused_by === 'string' && w.paused_by ? w.paused_by.replace(/\s+/g, '_') : 'unknown';
    return { text: `${role} ${id} is paused by ${by}`, busy: { task_id: held ? held.id : '-', dir: typeof w.worktree === 'string' ? w.worktree : null, paused_by: by } };
  }
  if (!LIVE.has(w.state) || (w.pid_alive === false && w.substrate !== 'codex')) return { text: `${role} ${id} is ${w.state}${w.pid_alive === false ? ' and its pid is gone' : ''}`, busy: null };
  const tasks = recheck || ((await env.core.task.list({})) || {}).tasks || []; // the rows the executor read moments ago for its recheck after the claim: used once, by the first check (no step write has happened since)
  const busy = tasks.find((t) => holdsLease(t) && t.lease.holder === id && t.state !== 'done' && t.state !== 'cancelled');
  const starting = w.state === 'starting' && w.pid_alive !== false; // a launch still coming up (a restart's relaunch holds the worker's slot): a task assigned now would be refused after its lease is written
  return busy ? { text: `${role} ${id} is busy with task ${busy.id}`, busy: { task_id: busy.id, dir: typeof w.worktree === 'string' ? w.worktree : null }, starting } : { text: null, busy: null, starting, rows: tasks, worker: w };
}
const unavailable = async (env, id, role) => (await availability(env, id, role)).text;

// A named worker that is only busy with another task is waited for, with no time bound, however many steps queue behind it (a build waits for a slot the
// same way): the step is skipped E_NOT_NOW, its claim is reopened and the step retaken once the worker is free. The claim row is rewritten, not added to, and
// the executor writes it again only when the worker's task changes. The text says what it waits for and since when the wait began. The wait ends in an exception only
// when the worker is gone: a missing one, one stopped by someone other than belay, or one that cannot be brought back (namedReady: a dead or belay-stopped worker is restarted first). A silent worker is still waited for (the silent restart and its wake are the only voice), and a
// paused one too, until it is resumed. No other worker takes its place on this
// path: the step is this worker's (the plan names it, or it built or refuted the work). A Claude Code worker can work in more trees than one, so its
// other task may be in another tree: the wait is for the worker, not for a folder.
const WAIT_RE = /^E_NOT_NOW: waiting for /;
// A wait row read back: { role, worker, busy, paused_by, since } or null. The one definition (the executor, the digest, the readers).
const WAIT_ROW = /^E_NOT_NOW: waiting for (\S+) (\S+), busy with task (\S+?)(?: \(paused by (\S+?)\))?, waiting since (\d+)/;
const parseWait = (error) => { const m = WAIT_ROW.exec(error || ''); return m ? { role: m[1], worker: m[2], busy: m[3], paused_by: m[4] || null, since: Number(m[5]) } : null; };
function busyOutcome(c, id, role, busy) {
  return { outcome: 'skipped', error: `E_NOT_NOW: waiting for ${role} ${id}, busy with task ${busy.task_id}${busy.paused_by ? ` (paused by ${busy.paused_by})` : ''}, waiting since ${c.waitSince || Date.now()}; the claim is reopened and the step retaken once it is ${busy.paused_by ? 'resumed and free' : 'free'}` };
}

// A fix waits for a review no worker holds: only the orchestrator assigning or cancelling it frees the fix, so the row says so, and the queue notice (which reads busy workers) does not group it.
const UNHELD_ROW = /^E_NOT_NOW: waiting for review (\S+), which no worker holds, waiting since (\d+)/;
const parseUnheld = (error) => { const m = UNHELD_ROW.exec(error || ''); return m ? { busy: m[1], since: Number(m[2]), worker: null, paused_by: null } : null; };
const unheldOutcome = (c, id) => ({ outcome: 'skipped', error: `E_NOT_NOW: waiting for review ${id}, which no worker holds, waiting since ${c.waitSince || Date.now()}; assign it or cancel it, and the fix is made once it answers` });

async function unavailableOutcome(c, env, id, role) {
  const a = await availability(env, id, role);
  if (!a.text) return null;
  return a.busy ? busyOutcome(c, id, role, a.busy) : exception(a.text);
}

// The refusals the assignment was always going to give a revived worker, found before it is restarted: the task's tree refuses the worker (E_PRECONDITION,
// core/tree-lease.cjs: a Codex worker, or one whose row names another task's tree, takes only a task of that tree; a worker with a home folder takes one in any tree no other worker holds or occupies), and a worker never judges work it built (E_SELF_REVIEW: the work, its fixes and its reviews are the rows it held). Nothing is written; null when none applies.
async function refusedAnyway(c, env, id, treeTask, role) {
  const w = (((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === id);
  if (role === 'builder') {
    try { await env.core.task.assign({ task_id: c.task_id, worker_id: id, ...require('./worker-dir.cjs').checkArgs(w), check_only: true }); } catch (e) { return exception(`the task could not be assigned: ${errText(e)}; ${id} was not restarted`); }
    return null;
  }
  // The core's rule (assertNotOwnReview -> review-cover.heldOnUnit): any lease the worker ever held on the work or on anything written to repair it. The same predicate (unitOf) over the rows task.list returns, and the lease history as the run manager reads it.
  const cover = require('../core/review-cover.cjs');
  const rows = ((await env.core.task.list({})) || {}).tasks || [];
  const ids = c.cover || [treeTask]; // a review made over several tasks: all of them
  const unit = cover.unitOf(rows, ids);
  const wrote = cover.treeAuthored(rows, id, ids, unit); // a review hand-back of its own with the reviewed tree changed: the core refuses that too (the newest hand-back of each review is what task.list shows)
  if (wrote) return exception(`E_SELF_REVIEW: ${cover.treeWhy(wrote, id)}; a worker cannot judge its own work, so give the review to a different worker (${id} was not restarted)`);
  const held = (((await env.core.task.list({ leased_to: id })) || {}).tasks || []).find((t) => unit.has(t.id) && Array.isArray(t.leases_of_worker) && t.leases_of_worker.length > 0);
  return held ? exception(`E_SELF_REVIEW: worker ${id} held a lease on ${held.id}${(c.cover || [treeTask]).includes(held.id) ? '' : `, a fix or follow-on of ${c.cover ? c.cover.join(' or ') : treeTask}`}, which the review judges; a worker cannot judge its own work or the fixes of it, so give the review to a different worker (${id} was not restarted)`) : null;
}

// A build or review step's named worker, ready to take the task: null when it is, else the step's end. A worker belay itself stopped (stopped_by retire, idle_stop or run_close)
// is brought back on its session exactly as a round brings back its builder (policy-rounds-run.cjs readyWorker: the same guards, the same one restart a step). A stop by
// the operator or the orchestrator, a kill, a worker that is gone and a restart that fails stay exceptions that name the remedy; a busy one is waited for as before.
// (No stopped_by "reassign" exists on this tree; a worker stood down by a reassign is another holder's choice and would not be undone either.)
async function namedReady(c, env, id, treeTask, role, label) {
  const a = await availability(env, id, label); // the one read a ready worker costs (the pass's read budget); only a worker that is not ready goes on
  if (a.starting && !a.busy) return { outcome: 'skipped', error: `E_NOT_NOW: ${id} is starting and is not up yet; the step is taken again once it is` }; // never assign to a launch still coming up (the same guard as a round's)
  if (!a.text) { c.seen = { rows: a.rows, worker: a.worker }; return require('./policy-rounds-run.cjs').lookOnRetake(c, env, a.worker, treeTask, role, label); } // the rows and the worker row it read, kept for the step's own check (the pass's read budget)
  if (a.busy) return busyOutcome(c, id, label, a.busy);
  if (id !== c.worker) return exception(a.text); // a replacement reviewer other than the step's own worker is not revived here
  const refused = await refusedAnyway(c, env, id, treeTask, role); // what the assignment would refuse anyway is refused before the worker is woken for it
  if (refused) return refused;
  const b = await require('./policy-rounds-run.cjs').readyWorker(c, env, treeTask, role, label);
  return b.res || null; // a named step has no spawn, so readyWorker never answers with a fresh worker here
}

// The assignment and the worker told of it: the outcome the step ends with. A throw keeps the row the step already wrote (invariant 5).
async function handOver(env, args, ref, pausedOk = false, wait = null) { // `wait`: the step, when the task is one it wrote and a temporary refusal is waited out (step-wait.cjs)
  // A message to a Codex worker relaunches it, which the shutdown refuses after the assignment's lease is written: so the lease is not written. The task stands as it was and the retake assigns it.
  if (env.startsRefused && env.startsRefused() && ((((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === args.worker_id) || {}).substrate === 'codex') return SG.skipped(`the adapter is shutting down, and a message to Codex worker ${args.worker_id} relaunches it; ${args.task_id} was not assigned and the retake assigns it`);
  let a;
  try { a = await env.assign(args); } catch (e) { if (pausedOk && e && e.code === 'E_PAUSED') return paused(`the run was paused as review task ${args.task_id} was assigned; it stands unassigned and the retake assigns it`); const w = wait && require('./step-wait.cjs').outcomeFor(wait, e, args.task_id); if (w) return w; return exception(`the task could not be assigned: ${errText(e)}`, ref); }
  if (a && a.existing === true) return a.superseded === true && a.new_lease ? { outcome: 'superseded', row_ref: `lease:${a.new_lease.id}` } : { outcome: 'done', row_ref: ref };
  const d = a && a.delivered;
  if (d && d.sent !== true) return exception(`assigned, but the worker was not told: ${d.reason || d.error || 'no reason'}`, ref);
  return { outcome: 'done', row_ref: ref };
}
async function fix(c, env) {
  if (c.peers && c.peers.length) { const p = c.peers[0]; return p.holder ? busyOutcome(c, p.holder, 'reviewer', { task_id: p.id }) : unheldOutcome(c, p.id); } // another review of the work has not answered: the fix waits for it (api.md), and the long-wait notice names the wait
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur.review || cur.review.state !== 'refuted' || cur.review.review_id !== c.review_id) return { outcome: 'skipped', error: `the review of ${c.task_id} is no longer ${c.review_id} refuted` };
  const b = await require('./policy-rounds-run.cjs').readyWorker(c, env, c.task_id, 'builder'); // a builder already dead is brought back (policy-rounds-run.cjs)
  if (b.res) return b.res;
  const made = await env.core.task.fixFromReview({ review_id: c.review_id, ...(c.judged ? { repairs: c.judged } : {}) }); // a review over several tasks: the one this fix is for
  const ref = `task:${made.id}`;
  if (made.existing === true) {
    // A fix the orchestrator made with fix_from_review for this refutation, whether before the step was due or between its claim and this call, that is open and held by nobody is the plan's to assign:
    // to the builder, like a round the plan made. One that somebody holds (the orchestrator named a worker) stands, and the step is superseded.
    const row = await env.core.task.get({ task_id: made.id });
    if (!(row && row.state === 'open' && !row.lease)) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref };
    return require('./policy-rounds-run.cjs').giveTask(c, env, b, { taskId: made.id, ref, written: true });
  }
  if (made.fix_notice) return exception(`fix_notice: ${made.fix_notice}`, ref); // past max_fix_rounds: the fix stays unassigned, the orchestrator decides
  return require('./policy-rounds-run.cjs').giveTask(c, env, b, { taskId: made.id, ref, written: true }); // the claim names the worker that took the fix
}

async function reReview(c, env) {
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const fixRow = tasks.find((t) => t.id === c.fix_id);
  const there = tasks.find((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(c.fix_id) && (!c.panel || require('./review-panel.cjs').byWorker(t, c.worker))); // a fix with several refuters: each one's own review
  const mine = there && leftOver(there) ? there : null; // the review an earlier try of this step wrote and could not hand over (step-wait.cjs)
  if (there && !mine) return { outcome: 'superseded', row_ref: `task:${there.id}` }; // the orchestrator made the review first
  if (!fixRow || fixRow.state !== 'done') return { outcome: 'skipped', error: `fix ${c.fix_id} is no longer done` };
  const b = await require('./policy-rounds-run.cjs').readyWorker(c, env, c.task_id, 'refuter'); // a refuter already dead is brought back, or a fresh reviewer of review.spawn
  if (b.res) return b.res;
  const refuted = tasks.find((t) => t.id === c.review_id);
  const covered = refuted && Array.isArray(refuted.depends_on) && refuted.depends_on.length > 1 ? refuted.depends_on : null; // a review that judged several tasks: this fix is for one of them
  const prompt = b.fresh ? await require('./fresh-reviewer.cjs').promptFor(env.core, { spec: `You refuted it in ${c.review_id};` }) : null; // a reviewer who did not refute it is told who did, and what was found
  const made = mine || await env.core.task.create({
    spec: `Re-review ${c.task_id} after fix ${c.fix_id}. You refuted it in ${c.review_id}; judge whether the fix answers your findings.${covered ? ` That review judged ${covered.length} tasks (${covered.join(', ')}); this fix is for ${c.task_id} only, so judge it against the findings that concern ${c.task_id}: ${require('../core/finding-scope.cjs').CONCERN}.` : ''}${refuted && refuted.spec ? `\n\n${NB.strip(refuted.spec)}` : ''}${NB.section(tasks, tasks.find((t) => t.id === c.task_id) || fixRow)}`, // the neighbours are composed afresh: the refuted review's own section is not carried
    acceptance: { verdict: true }, depends_on: [c.fix_id], ...(fixRow.memory_queries && fixRow.memory_queries.length ? { memory_queries: fixRow.memory_queries } : {}),
  });
  const ref = `task:${made.id}`;
  if (made.existing === true && !mine) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref }; // a review of the fix stands: it is not assigned again
  const given = await require('./policy-rounds-run.cjs').giveTask(c, env, b, { taskId: made.id, ref, prompt, written: true });
  // The plan does not take a refused re-review again (the step's exception halts it): the words say what finishes it, in the sentence's own tail; the wake (review-refused-wake.cjs) says the same: another reviewer, then integrate the fix once it holds.
  return given.outcome === 'exception' && /E_SELF_REVIEW/.test(String(given.error)) ? { ...given, error: String(given.error).replace(/ so give the review to a different worker$/, ' so integrate after the review is given to a different worker') } : given;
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
  if (c.made) return require('./made-review-run.cjs').run(c, env); // a review the orchestrator made, with a review step of its own: it exists, and is only handed out
  const tasks = ((await env.core.task.list({})) || {}).tasks || [];
  const reviews = tasks.filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(c.task_id));
  const left = reviews.find((t) => leftOver(t)); // a review an earlier try of this step made and a pause kept from being handed over
  // A panel's step looks for its own review (its reviewer's), and the first yields only to one the orchestrator made.
  const there = left ? null : c.panel ? reviews.find((t) => t.policy_made && c.worker && require('./review-panel.cjs').byWorker(t, c.worker)) : reviews[0];
  if (there && c.panel) return exception(`entry ${c.entry} resolves to ${c.worker}, who already reviews ${c.task_id} as ${there.id} for another entry: one worker is never two of a work's reviews, so amend the plan's review list to name another reviewer for it`, `task:${there.id}`);
  if (there) return { outcome: 'superseded', row_ref: `task:${there.id}` }; // the orchestrator made the review first
  const work = tasks.find((t) => t.id === c.task_id);
  if (!work || work.state !== 'done') return { outcome: 'skipped', error: `${c.task_id} is no longer done` };
  let spawn = c.review && c.review.spawn ? c.review.spawn : null;
  let reviewer = c.worker; // the one who judges: the plan's, or for a follow-up in the work's tree the reviewer that raised the findings (policy-follow-up.cjs)
  if (c.fallback_review) { // that reviewer is waited for while it is busy or paused, and replaced by the plan's reviewer only when it is gone
    const out = await unavailableOutcome(c, env, c.worker, 'reviewer');
    if (out && out.outcome !== 'exception') return out;
    if (out) {
      let back = c.fallback_review;
      if (c.alternatives) { // a panel: the entry that replaces a raiser who is gone is one whose reviewer is live and is neither the follow-up's builder nor another raiser
        back = null;
        for (const e of c.alternatives) {
          const w = e.worker || (e.spawn && e.spawn.worker_id) || null;
          if (w && (c.exclude || []).includes(w)) continue;
          if (e.spawn || !((await unavailableOutcome(c, env, w, 'reviewer')))) { back = e; break; }
        }
        if (!back) return out; // none: the exception stands, and no review task is made to stay unassigned
      }
      spawn = back.spawn || null; reviewer = back.worker || (spawn && spawn.worker_id) || null;
    }
  }
  let tree = null;
  if (spawn) {
    if (!env.spawn) return exception('the plan spawns its reviewer and this run has no spawn path');
    tree = await reviewTree(env, c);
    if (!tree) return exception(`the work ${c.task_id} has no belay worktree for a reviewer to review, so nothing was spawned`);
  } else if (!c.fallback_review || reviewer !== c.worker) { // the raiser of a follow-up was checked above (waited for, or replaced by the plan's reviewer)
    const out = c.review && c.review.share ? await require('./review-share-run.cjs').ready(c, env, reviewer, c.task_id) : await namedReady(c, env, reviewer, c.task_id, 'refuter', 'reviewer'); // a label's reviewer: the same, with the way on in a refusal (review-share-run.cjs)
    if (out) return out;
  }
  if (c.panel && !spawn && reviewer) { const refused = await refusedAnyway(c, env, reviewer, c.task_id, 'refuter'); if (refused) return refused; } // a panel entry that names the work's own builder: refused before a review task is made to stay unassigned
  // The pause gate comes before the first write: a refusal writes nothing, and the claim is reopened at the resume.
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return paused('the run is paused');
  const delta = FUP.sameTree(work) && work.base ? `

This is a follow-up worked in the work's own tree, after the work was reviewed and merged. Judge only what changed since commit ${work.base} (git diff ${work.base}..HEAD): the work up to that commit is already reviewed and merged.` : '';
  const made = left || await env.core.task.create({
    spec: `Review ${c.task_id}: judge whether its work meets its acceptance.${work.spec ? `

${work.spec}` : ''}${delta}${NB.section(tasks, work)}`, // the other work of the run, as data (review-neighbours.cjs)
    acceptance: { verdict: true }, depends_on: [c.task_id], ...(work.memory_queries && work.memory_queries.length ? { memory_queries: work.memory_queries } : {}), // the work's search lines
  });
  const ref = `task:${made.id}`;
  if (made !== left && made.existing === true) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref }; // a review of the work stands: it is not assigned or spawned for again
  return deliver(c, env, made, ref, { spawn, tree, reviewer });
}

// The lease a spawn granted its worker, or null. The spawn answers with the id of the lease it wrote (`lease_id`): a live lease of the spawned worker stands, and so does that
// very lease once the worker has handed the task back before this read (the task's `last_lease`). A lease of another holder, or an older one of the same worker, is not it.
async function spawnedLease(env, taskId, row) {
  const t = (await env.core.task.get({ task_id: taskId })) || {};
  const id = row && row.id;
  if (t.lease && t.lease.holder === id) return t.lease;
  const l = t.last_lease;
  return row && row.lease_id && l && l.id === row.lease_id && l.holder === id ? l : null;
}

// The hand-over of a review task to its reviewer: assigned to the named worker, or the reviewer spawned in `tree` with the task (the spawn assigns it under the
// step's claim). Shared by the review step on a done work and by the step that drives a review the orchestrator made (made-review-run.cjs).
async function deliver(c, env, made, ref, { spawn, tree, reviewer }) {
  if (!spawn) return handOver(env, { task_id: made.id, worker_id: reviewer }, ref, true); // a pause between the gate above and this assignment is a retake, as it is for a spawn
  let row;
  try { row = await env.spawn({ substrate: spawn.substrate || 'claude-code', worktree: tree, task_id: made.id, agent_type: spawn.agent_type, ...(spawn.model ? { model: spawn.model } : {}), ...(spawn.effort ? { effort: spawn.effort } : {}), worker_id: reviewer || undefined }); } catch (e) { if (e && e.code === 'E_PAUSED') return paused(`the run was paused as the reviewer was spawned; review task ${made.id} stands unassigned and the retake assigns it`); if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down as the reviewer was spawned; review task ${made.id} stands unassigned and the retake assigns it`); return exception(`the reviewer could not be spawned: ${errText(e)}${spawn.worker_id ? `; the plan names spawn.worker_id ${spawn.worker_id}, and a reviewer shared by several works is review: { worker: <id> }, not a spawn` : ''}`, ref); }
  const held = await spawnedLease(env, made.id, row);
  if (!held) return exception(`spawned ${row && row.id}, but it holds no lease on ${made.id}`, ref);
  return { outcome: 'done', row_ref: ref, ...(c.fallback_review && row ? { worker_id: row.id, spawned: row.id } : {}) }; // a replacement for the raiser is named on the step and retired like any reviewer a step spawns
}

// Where a dependent's tree is cut from: the run's branch when work it depends on merged, else the branch of its one done dependency when neither its plan nor the dependency's merges, else HEAD.
const baseOf = (c, env) => (c.from_run && env.runId ? { base: `belay/integrate/${env.runId}` } : c.base_branch ? { base: c.base_branch } : {});

// A named builder's task with no tree: cut it one now, exactly as the spawn path does (see baseOf: the run's branch, a finished dependency's branch, else HEAD). The worker is
// checked first, so a refusal leaves no orphan tree: a worker launched inside a tree, or a Codex worker, cannot work in a tree cut for another task (tree-lease.cjs).
async function namedTree(c, env, t) {
  if (t.worktree && t.worktree.path && !t.worktree.removed_at) return null; // its own tree, or one it works in through tree_of
  if (!env.core.task.worktreeCreate) return null;
  const seen = c.seen && c.seen.worker && c.seen.worker.id === c.worker ? c.seen : null; // read by namedReady moments ago: no second read
  const w = seen ? seen.worker : (((await env.core.worker.list({})) || {}).workers || []).find((x) => x.id === c.worker);
  const norm = (p) => String(p).split(String.fromCharCode(92)).join('/').replace(/\/+$/, '').toLowerCase();
  const folder = w && typeof w.worktree === 'string' && w.worktree ? norm(w.worktree) : null;
  const rows = seen && seen.rows ? seen.rows : ((await env.core.task.list({})) || {}).tasks || [];
  const trees = (live) => !!folder && rows.some((r) => (r.state === 'cancelled') !== live && r.worktree && r.worktree.path && !r.worktree.removed_at && (folder === norm(r.worktree.path) || folder.startsWith(`${norm(r.worktree.path)}/`)));
  const inTree = trees(true);
  const why = !w ? null : w.substrate !== 'claude-code' ? 'is not a Claude Code worker' : inTree ? 'was launched inside a tree' : null;
  if (why) return exception(`task ${c.task_id} needs a tree of its own and ${c.worker} ${why}, which cannot work in a tree cut for another task, so no tree was cut: name a Claude Code worker launched from a home folder, give the plan a spawn for its builder, or make the task with tree_of a task that has a tree`);
  if (w && w.substrate === 'claude-code' && trees(false)) return null; // a builder left in the tree of a cancelled task is handed the task as it always was, with no tree
  try { await env.core.task.worktreeCreate({ task_id: c.task_id, ...baseOf(c, env) }); } catch (e) {
    if (e && e.code === 'E_ARGS' && /records no project directory/.test(String(e.message))) return null; // a run with no repository has no tree to cut: the task goes to the worker as it always did
    return exception(`task ${c.task_id} has no belay worktree and one could not be made: ${errText(e)}`);
  }
  return null;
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
    // A task with no tree gets one now, cut from the base baseOf names (so the work it depends on is in it), else from HEAD.
    if (!tree && env.core.task.worktreeCreate) {
      try { const made = await env.core.task.worktreeCreate({ task_id: c.task_id, ...baseOf(c, env) }); tree = made && made.worktree && made.worktree.path; } catch (e) { return exception(`task ${c.task_id} has no belay worktree and one could not be made: ${errText(e)}`); }
    }
    if (!tree) return exception(`task ${c.task_id} has no belay worktree to start a builder in, so nothing was spawned: create it with worktree: true, or assign it yourself`);
  } else {
    const out = require('./build-share-run.cjs').worded(await namedReady(c, env, c.worker, c.task_id, 'builder', 'builder'), c);
    if (out) return out;
    if (c.integrate || (c.build && c.build.share)) { // a shared builder is handed each task's own tree, so every task of a label is cut one // only a plan that merges needs the tree: a plan that does not hands the task over as it always did
      const cut = await namedTree(c, env, t); // a task with no tree of its own (or through tree_of) is cut one, as the spawn path does, once the worker is known able to work in it
      if (cut) return cut;
    }
  }
  const run = env.core.run ? ((await env.core.run.get({})) || {}).run : null;
  if (run && run.paused_at != null) return paused('the run is paused');
  const leaseRef = async () => { const l = ((await env.core.task.get({ task_id: c.task_id })) || {}).lease; return l && l.id ? `lease:${l.id}` : `task:${c.task_id}`; }; // the row the step wrote is the lease
  if (!spawn) { const r = await handOver(env, { task_id: c.task_id, worker_id: c.worker }, `task:${c.task_id}`, true); if (r.outcome === 'done') r.row_ref = await leaseRef(); return r; }
  let row;
  try { row = await env.spawn({ substrate: spawn.substrate || 'claude-code', worktree: tree, task_id: c.task_id, agent_type: spawn.agent_type, ...(spawn.model ? { model: spawn.model } : {}), ...(spawn.effort ? { effort: spawn.effort } : {}), worker_id: c.worker }); } catch (e) { if (e && e.code === 'E_PAUSED') return paused(`the run was paused as the builder was spawned; task ${c.task_id} stands unassigned and the retake assigns it`); if (SG.isRefusal(e)) return SG.skipped(`the adapter is shutting down as the builder was spawned; task ${c.task_id} stands unassigned and the retake assigns it`); return exception(`the builder could not be spawned: ${errText(e)}`); }
  const held = await spawnedLease(env, c.task_id, row);
  if (!held) return exception(`spawned ${row && row.id}, but it holds no lease on ${c.task_id}`);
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
  // A retry for merged work (a held fix not on the branch yet) that ends without the fix on it (the core answered with an existing merge, or an entry that does not
  // cover the fix) would leave the claim finished and the fix still due, and nothing would wake the orchestrator: say so as the step's own exception.
  const unlanded = async () => {
    if (!c.retry || row.state === 'failed' || row.state === 'conflict' || row.passed === false) return null;
    for (const id of c.task_ids.filter((t) => t !== c.task_id)) { const t = await env.core.task.get({ task_id: id }); if (t && t.integration && t.integration.state !== 'merged') return id; }
    return null;
  };
  if (row.existing === true) { const left = await unlanded(); return left ? exception(`integration ${row.id} did not land ${left}; merge it by hand`, ref) : { outcome: row.superseded === true ? 'superseded' : 'done', row_ref: ref }; }
  if (row.state === 'failed') return exception(`integration ${row.id} failed${row.error ? `: ${String(row.error.message || row.error).slice(0, 200)}` : ''}`, ref);
  if (row.state === 'conflict') return { outcome: 'done', row_ref: ref }; // a conflict is a finished step: the row carries passed:false too, but only E3 wakes for it
  if (row.passed === false) { // fixable: the plan's fix step takes the failed checks as a round (policy-rounds.cjs), but only of the task whose check failed: a task landed earlier may have no plan or no fix step
    if (!c.fixable) return exception(`integration ${row.id} checks failed`, ref);
    const RF = require('./policy-rounds.cjs'), byId = new Map((((await env.core.task.list({})) || {}).tasks || []).map((t) => [t.id, t]));
    const blamed = RF.failedTask(row, Array.isArray(row.task_ids) ? row.task_ids : [c.task_id]);
    if (RF.fixingPlan(byId.get(blamed), (t) => require('./policy-exec.cjs').planOf(t, byId))) return { outcome: 'done', row_ref: ref };
    return exception(`E_RED_HEAD: ${row.id} ${String(row.head_sha || '').slice(0, 7)} ${blamed}`, ref); // nothing carries this red: the wake names the task, the merge and the head (policy-wakes.cjs E8)
  }
  const left = await unlanded();
  if (left) return exception(`integration ${row.id} did not land ${left}; merge it by hand`, ref);
  return { outcome: 'done', row_ref: ref }; // a conflict is a finished step too: the integration row says so and the exception wake carries it
}

// follow_up: a held review's should-fix findings become a follow-up task (ADR 0064, counted against max_follow_ups, never a fix round). By default
// the builder that wrote the work takes it in the work's own tree, as it takes a fix, once the work has merged (policy-follow-up.cjs owed: a plan that merges owes
// it only then, so no commit of it can reach the integration branch unreviewed, and the work's merge is never held back); the follow-up is a second, small merge. The
// plan's review step then sends it to the reviewer that raised the findings, who is left where it is while a dead builder is brought back. A builder that cannot take it
// (gone and not brought back, or none recorded) leaves today's follow-up: a tree of its own cut at the judged head, built by the plan's build step like
// any open task; the digest says so. A builder that is only busy or being restarted is waited for. The follow-up is written by the step, so it takes
// the work's plan. A refusal (the cap reached since the claim) is an exception that halts the work.
async function followUp(c, env) {
  const cur = await env.core.task.get({ task_id: c.task_id });
  if (!cur.review || cur.review.state !== 'holds' || (cur.review.review_id !== c.review_id && !c.other)) return { outcome: 'skipped', error: `the review of ${c.task_id} is no longer ${c.review_id} holding` };
  const RR = require('./policy-rounds-run.cjs');
  let b = null; // the builder to give it to; null: the follow-up is made in a tree of its own
  if (c.worker) { // c.worker is named only where belay merges the work first (the plan has an integrate step); otherwise the follow-up is made in a tree of its own
    const r = await RR.readyWorker(c, env, c.task_id, 'builder'); // a builder already dead is brought back (policy-rounds-run.cjs)
    if (r.res && r.res.outcome !== 'exception') return r.res;
    if (r.worker) b = r;
  }
  let made;
  try { made = await env.core.task.fixFromReview({ review_id: c.review_id, follow_up: true, ...(b ? { same_tree: true } : {}), ...(c.judged ? { repairs: c.judged } : {}) }); } catch (e) {
    // The work's tree is not clear (core refuses a second follow-up there while anything on the branch can still merge): not now, never an exception. The claim is reopened and the step retaken once it is.
    if (e && e.code === 'E_PRECONDITION' && e.detail && e.detail.tree_not_clear === true) return { outcome: 'skipped', error: `E_NOT_NOW: the tree of ${c.task_id} is not clear (${String(e.message).slice(0, 200)}); the claim is reopened and the step retaken once it is` };
    throw e;
  }
  const ref = `task:${made.id}`;
  if (made.existing === true) {
    // One an earlier try of this step made in the work's tree and never gave to anyone is the step's to give; any other stands (the orchestrator's, or another tree's).
    const row = await env.core.task.get({ task_id: made.id });
    if (!(b && row && row.state === 'open' && !row.lease && row.worktree && row.worktree.inherited_from != null)) return { outcome: made.superseded === true ? 'superseded' : 'done', row_ref: ref };
    return RR.giveTask(c, env, b, { taskId: made.id, ref, written: true });
  }
  if (!b) return { outcome: 'done', row_ref: ref };
  return RR.giveTask(c, env, b, { taskId: made.id, ref, written: true }); // the claim names the worker that took it
}

// rerun_merge: the checks of a merge that did not finish are run again alone, in a merge call of their own (the checks that passed at this head are reused, so only the
// unfinished ones run, each with the call's full budget). The row it writes says whether they passed; if they still do not finish, E13 wakes the orchestrator.
async function rerunMerge(c, env) {
  let row;
  try { row = await env.core.integration.merge({ task_ids: c.task_ids }); } catch (e) {
    if (e && e.code === 'E_BUSY' && e.detail && (e.detail.running_integration || /^integrate:/.test(String(e.detail.key || '')))) return { outcome: 'skipped', error: `E_NOT_NOW: a merge into the run's branch is running; the re-check is taken again` };
    throw e;
  }
  const ref = `integration:${row.id}`;
  if (row.state === 'failed') return exception(`integration ${row.id} failed${row.error ? `: ${String(row.error.message || row.error).slice(0, 200)}` : ''}`, ref);
  return { outcome: 'done', row_ref: ref };
}

const RUNNERS = { build, review, fix, re_review: reReview, integrate, rerun_merge: rerunMerge, follow_up: followUp, relaunch: (c, env) => require('./policy-relaunch.cjs').run(c, env), restart_silent: (c, env) => require('./policy-silent.cjs').run(c, env), return: (c, env) => require('./policy-return.cjs').run(c, env) };

async function run(c, env) {
  const f = RUNNERS[c.step] || require('./policy-rounds-run.cjs').RUNNERS[c.step];
  if (!f) return { outcome: 'skipped', error: `step ${c.step} is not one this version takes` };
  try { return await f(c, env); } catch (e) { return exception(errText(e)); }
}

module.exports = { run, deliver, reviewTree, paused, namedReady, unavailable, availability, busyOutcome, WAIT_RE, parseWait, parseUnheld, handOver, exception, errText, spawnFor, leftOver, RUNNERS };
