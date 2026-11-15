'use strict';
// task-agents.cjs — what the plans in a task.create call will spawn if left as they are, and how many workers the run has now. Facts, no advice:
// the orchestrator decides the size of the swarm. Derived from the stored plans after the write, never stored.
//   { builders, reviewers, live_workers, parked_workers?, pending_spawns?, per_follow_up? }
// `builders` counts the tasks whose plan spawns a builder that has not run yet (the task is open and unleased); `reviewers` the tasks whose plan
// spawns a reviewer and that have no review standing. A plan naming any worker spawns nothing (a dead named worker is an exception, not a spawn). A
// review task, a fix (repairs) and a follow-up are not counted: the plan never builds or reviews them (policy-exec.cjs). `per_follow_up` is present
// when a counted plan has follow_up: "plan": by default a follow-up is worked, once the work has merged, by the builder that wrote the work, in the
// work's tree, and re-checked by the reviewer that raised the findings, so each one adds 0 builders and 0 reviewers. {0,0} is that default case only: a builder that is
// gone (not brought back), or a work with no belay tree to share (its build names a worker), leaves the follow-up to the plan's own build step, and a reviewer that is gone
// leaves the re-check to its review step; those spawn what the plan says. That is a fact of the run, not of the plan, so the figure does not count it. On an amend the figure is the total of that task under the new plan, not the change from the
// old one. Tasks whose review steps carry one `share` label count ONE reviewer between them, and none when the label's reviewer is already spawned or being spawned (review-share.cjs); tasks whose build spawns carry one `share` label count ONE builder the same way (build-share.cjs). `pending_spawns` is what the plans of the run's OTHER tasks still have to spawn (created earlier, not yet spawned), so the orchestrator
// sees the total it has committed to. `live_workers` are alive ones (and a resting Codex worker); `parked_workers` are paused ones, which hold the
// run open and relaunch.

const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const RS = require('./review-share.cjs');
const BS = require('./build-share.cjs');

const LIVE = new Set(['starting', 'running', 'idle']);

// The run's workers now: alive ones and parked (paused) ones, apart.
function workersOf(store, runId) {
  let live = 0, parked = 0;
  for (const w of rows.currentAll(store, 'worker')) {
    if (w.run_id !== runId) continue;
    if (w.state === 'paused') parked++;
    else if (LIVE.has(w.state) && (pidAlive(w.pid) || (w.substrate === 'codex' && w.state === 'idle'))) live++;
  }
  return { live, parked };
}

const isReview = (t) => !!(t && t.acceptance && t.acceptance.verdict === true);

// The entries of a plan's review that have no review yet. `holders`: [{ w: who holds each review the task has (null while unassigned), plan: a plan step made it }]. A review stands for the
// entry whose worker holds it; a review a plan step made for a spawning entry stands for the first entry still without one; of a LIST, a review the orchestrator made by anyone else is an
// extra one and stands for none (the executor's rule, run/review-panel.cjs handSatisfied); of a single step, it stands for it.
function unreviewed(entries, holders) {
  const left = holders.slice(), done = new Set();
  entries.forEach((e, i) => {
    const w = e.worker || (e.spawn && e.spawn.worker_id);
    const at = w ? left.findIndex((h) => h.w === w) : -1;
    if (at >= 0) { left.splice(at, 1); done.add(i); }
  });
  for (const h of left) { if (entries.length > 1 && !h.plan) continue; const i = entries.findIndex((e, j) => !done.has(j)); if (i >= 0) done.add(i); }
  return entries.filter((e, i) => !done.has(i));
}

// The spawns the plans of `tasks` still have ahead of them, and the follow-up shapes of those plans.
function ahead(tasks, reviewed, leased, labels, builds) {
  let builders = 0, reviewers = 0;
  const shapes = [];
  for (const t of tasks) {
    const p = t && t.policy;
    if (!p || typeof p !== 'object' || t.repairs || t.follows_up || t.state === 'cancelled') continue;
    const made = isReview(t); // a review the orchestrator made with a spawned reviewer of its own: one reviewer for the one review, not yet spawned while it is open and held by no one
    if (made && (!require('./review-made.cjs').isMade(t) || t.state !== 'open' || leased.has(t.id) || t.handoff != null)) continue;
    const spawnsBuild = !made && !!(p.build && p.build.spawn);
    if (spawnsBuild && t.state === 'open' && !leased.has(t.id)) {
      const bl = BS.labelOf(p); // a build label is one builder for all its tasks, and none when its builder already exists or is being spawned
      if (!bl) builders++; else if (!builds.has(bl)) { builds.add(bl); builders++; }
    }
    for (const e of unreviewed(require('./review-entries.cjs').entries(p.review), reviewed.get(t.id) || []).filter((x) => x.spawn)) { // a panel spawns for each of its entries that spawns and has no review yet (a made review is one entry with no review of its own)
      const l = typeof e.share === 'string' ? e.share : null;
      if (!l) reviewers++;
      else if (!labels.has(l)) { labels.add(l); reviewers++; } // one reviewer for a label, and none when it already exists
    }
    if (!made && p.follow_up === 'plan') shapes.push([0, 0]);
  }
  return { builders, reviewers, shapes };
}

function of(store, tasks, runId) {
  const all = rows.currentAll(store, 'task');
  // Each task's newest lease: one query for the run, not one per task. `leased`: those not released; `holderOf`: who held it.
  const newest = store.p('SELECT l.task_id AS id, l.holder AS holder, l.released_at AS released_at FROM lease l JOIN (SELECT task_id, MAX(seq) AS m FROM lease GROUP BY task_id) x ON l.seq = x.m').all();
  const leased = new Set(newest.filter((r) => r.released_at == null).map((r) => r.id));
  const holderOf = new Map(newest.map((r) => [r.id, r.holder]));
  const reviewed = new Map(); // task id -> who holds each review it has (null while unassigned)
  const made = require('./policy-stamp.cjs').policyMadeIds(store);
  for (const o of all) {
    if (isReview(o) && o.state !== 'cancelled') for (const d of Array.isArray(o.depends_on) ? o.depends_on : []) reviewed.set(d, (reviewed.get(d) || []).concat([{ w: (o.handoff && o.handoff.by) || holderOf.get(o.id) || require('./review-made.cjs').intendedWorker(o), plan: made.has(o.id) }]));
  }
  const labels = new Set(RS.serving(store, runId).keys()); // a label whose reviewer exists or is being spawned adds none
  const builds = new Set(BS.serving(store, runId).keys()); // a build label whose builder exists or is being spawned adds none
  const ids = new Set(tasks.map((t) => t.id));
  const others = ahead(all.filter((t) => t.run_id === runId && !ids.has(t.id)), reviewed, leased, labels, builds); // first: a label the run's other tasks already carry is spawned for them, and these tasks join it
  const mine = ahead(tasks, reviewed, leased, labels, builds);
  let per = null;
  if (mine.shapes.length) {
    const same = mine.shapes.every((s) => s[0] === mine.shapes[0][0] && s[1] === mine.shapes[0][1]);
    per = { builders: Math.max(...mine.shapes.map((s) => s[0])), reviewers: Math.max(...mine.shapes.map((s) => s[1])), ...(same ? {} : { varies: true }) };
  }
  const w = workersOf(store, runId);
  return {
    builders: mine.builders, reviewers: mine.reviewers,
    ...(per ? { per_follow_up: per } : {}),
    live_workers: w.live, ...(w.parked ? { parked_workers: w.parked } : {}),
    ...(others.builders || others.reviewers ? { pending_spawns: { builders: others.builders, reviewers: others.reviewers } } : {}),
  };
}

module.exports = { of, workersOf };
