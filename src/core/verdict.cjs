'use strict';
// verdict.cjs — the `verdict` acceptance check (ADR 0025 decision 3). A review task's evidence is a
// verdict a worker handed back on release, not a command. belay proves who said it, under which lease,
// and that the speaker never held a lease on the work it judged; it does not prove the verdict is right.
// Pure over the store: no fs, process or git calls. methods-task.cjs requires it lazily, inside
// evaluate, so it is loaded only by a write path and never when a core is merely opened for a read.

const rows = require('./rows.cjs');
const RV = require('./review-verdicts.cjs');
const { isBlocking } = require('./finding-quote.cjs');

const MAX_FINDINGS = 50;

// Every lease row (all seqs) the worker ever held on one of these tasks.
function heldLeaseOn(store, workerId, taskIds) {
  if (!taskIds.length) return null;
  const marks = taskIds.map(() => '?').join(', ');
  const sql = `SELECT task_id, id FROM lease WHERE holder = ? AND holder_role = 'worker' AND task_id IN (${marks}) ORDER BY seq LIMIT 1`;
  return store.p(sql).get(workerId, ...taskIds) || null;
}

function verdictCheck(store, task) {
  const started = Date.now();
  const dependsOn = Array.isArray(task.depends_on) ? task.depends_on : [];
  const h = task.handoff && typeof task.handoff === 'object' ? task.handoff : null;
  const r = h && h.result && typeof h.result === 'object' && !Array.isArray(h.result) ? h.result : null;
  const detail = {
    verdict: r ? r.verdict : null,
    summary: r ? r.summary : null,
    findings: r && Array.isArray(r.findings) ? r.findings.slice(0, MAX_FINDINGS) : null,
    judged_by: h ? h.by : null,
    lease_id: h ? h.lease_id : null,
    handoff_at: h ? h.at : null,
    depends_on: dependsOn,
    // ADR 0054 amendment 1: what changed in the reviewer's tree between the lease's grant and the hand-back (a flag, never a fail).
    ...(h && h.tree ? { tree: h.tree, tree_changed: h.tree.changed } : {}),
    ...(h && h.scratch ? { scratch: h.scratch, scratch_over_limit: h.scratch.over_limit } : {}),
  };
  const notExecutable = (reason) => ({
    kind: 'verdict', executable: false, passed: false, ms: Date.now() - started, detail: { ...detail, reason },
  });

  // A hold that lists a blocking finding says two things at once: the work would be merged and the finding acted on by nobody. It is no verdict; the reviewer says which it is.
  // `form.contradicted`: the tasks it is so for, which the wakes name.
  const contradicted = (ids, findings) => {
    const title = require('./methods-task-fix.cjs').findingLine(findings.find(isBlocking)).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 160);
    const x = notExecutable(`the verdict holds, but the findings list a blocking one (${title}): a review with a blocking finding is refuted. Hand back refuted. Only when the finding meets none of (a) to (d) of the Review standard, give it the severity should-fix or note instead, and say why in your summary`);
    x.detail.form = { missing: [], unknown: [], bad: [], contradicted: ids, finding: title };
    return x;
  };

  if (!dependsOn.length) return notExecutable('a review task needs at least one depends_on entry: a review reviews something');
  if (!h) return notExecutable('the task has no handoff: no worker has handed back a result on release');
  // ADR 0025 amendment 1: only the task's current lease, once released, can carry the judged hand-back.
  const lease = typeof h.lease_id === 'string' ? rows.currentLeaseForTask(store, task.id) : null;
  if (!lease) return notExecutable(`handoff lease ${h.lease_id} is not a lease on task ${task.id}`);
  if (lease.id !== h.lease_id) return notExecutable(`handoff lease ${h.lease_id} was superseded: task ${task.id}'s current lease is ${lease.id}, so this hand-back is stale`);
  if (lease.released_at == null) return notExecutable(`lease ${lease.id} on task ${task.id} is not released, so its holder has not handed back`);
  if (lease.holder_role !== 'worker') return notExecutable(`handoff lease ${h.lease_id} was held by ${lease.holder_role}, not a worker`);
  if (lease.holder !== h.by) return notExecutable(`handoff lease ${h.lease_id} was held by ${lease.holder}, not by ${h.by}, who wrote the handoff`);
  // A review over several tasks may hand back a verdict for each (review-verdicts.cjs); one overall verdict means it for every task, as before.
  const per = dependsOn.length > 1 && r && r.verdicts !== undefined ? RV.parse(r.verdicts, dependsOn, MAX_FINDINGS) : null;
  if (per && per.error) { const x = notExecutable(per.error); x.detail.form = { missing: per.missing, unknown: per.unknown, bad: per.bad }; return x; }
  if (per && r.verdict !== undefined && r.verdict !== 'holds' && r.verdict !== 'refuted') return notExecutable("handoff result.verdict must be 'holds' or 'refuted' when it is given beside result.verdicts");
  if (!per && (!r || (r.verdict !== 'holds' && r.verdict !== 'refuted'))) return notExecutable("handoff result.verdict must be 'holds' or 'refuted'");
  if (typeof r.summary !== 'string' || !r.summary.trim()) return notExecutable('handoff result.summary must be a non-empty string');
  const cover = require('./review-cover.cjs');
  const own = cover.heldOnUnit(store, h.by, dependsOn, task.id); // the work and every fix of it, for each task the review covers; a reviewer that wrote in the tree is an author too
  if (own && own.tree) return notExecutable(`${cover.treeWhy(own, h.by)}, and a worker cannot judge its own work; give ${own.reviewed_task_id} to a different worker to judge`);
  if (own) return notExecutable(own.task_id === own.reviewed_task_id ? `worker ${h.by} held lease ${own.id} on ${own.task_id}, a task under review, and a worker cannot judge its own work`
    : `worker ${h.by} held lease ${own.id} on ${own.task_id}, a fix or follow-on of ${own.reviewed_task_id}, a task under review, and a worker cannot judge its own work`);

  if (per) { // the check passes when every covered task holds; the per-task map and the findings of all of them ride the detail
    const all = dependsOn.every((id) => per.map[id].verdict === 'holds');
    // An overall verdict beside the map must agree with it: a refutation is never overridden, and a hold is never read over a refuted task.
    if (r.verdict !== undefined && (r.verdict === 'holds') !== all) return notExecutable(`result.verdict is '${r.verdict}' but result.verdicts ${all ? 'refutes no task' : `refutes ${dependsOn.filter((id) => per.map[id].verdict !== 'holds').join(', ')}`}; make them agree (a refutation of any task makes the overall verdict refuted)`);
    const top = Array.isArray(r.findings) ? r.findings : [];
    // Each held task with a blocking finding of its own, or with one beside the map that concerns held tasks only (finding-scope.cjs): a refuted task's fix would answer it.
    const FS = require('./finding-scope.cjs'), held = (id) => per.map[id].verdict === 'holds', covered = dependsOn.map((id) => rows.current(store, 'task', id)).filter(Boolean);
    for (const [ids, findings] of [...dependsOn.filter(held).map((id) => [[id], per.map[id].findings]), ...top.map((f) => [dependsOn.filter((id) => FS.scope([f], covered, { id }).findings.length), [f]])]) {
      if (findings.some(isBlocking) && ids.every(held)) return contradicted(ids, findings);
    }
    return { kind: 'verdict', executable: true, passed: all, ms: Date.now() - started, detail: { ...detail, verdict: all ? 'holds' : 'refuted', findings: top.concat(dependsOn.flatMap((id) => per.map[id].findings)).slice(0, MAX_FINDINGS), verdicts: per.map, ...(top.length ? { top_findings: top.slice(0, MAX_FINDINGS) } : {}) } };
  }
  if (r.verdict === 'holds' && Array.isArray(r.findings) && r.findings.some(isBlocking)) return contradicted(dependsOn, r.findings);
  return { kind: 'verdict', executable: true, passed: r.verdict === 'holds', ms: Date.now() - started, detail };
}

module.exports = { verdictCheck, heldLeaseOn, MAX_FINDINGS };
