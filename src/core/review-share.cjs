'use strict';
// review-share.cjs — tasks whose plan's review step carries the same `share` label use ONE plan-spawned reviewer. The label is the orchestrator's; the reviewer
// is the worker the label's first review step spawned, read back from the claims made under the label (policy_step: their worker_id and the `share` column the claim records), so an amend of a plan later does not move it.
// Each task still gets its own review task and its own verdict; the reviewer takes them one at a time. Pure over rows, plus one store read for the core's readers
// (task-agents.cjs, task-preview.cjs, status.get). Facts only.

const parsePlan = (p) => { if (p && typeof p === 'object') return p; try { const v = typeof p === 'string' ? JSON.parse(p) : null; return v && typeof v === 'object' ? v : null; } catch { return null; } };
const labelOf = (plan) => { const r = plan && plan.review; return r && typeof r === 'object' && !Array.isArray(r) && typeof r.share === 'string' ? r.share : null; }; // a single step's label; a panel's are labelsOf
const labelsOf = (plan) => require('./review-entries.cjs').labelsOf(plan);
// A work task's own label, or a review the orchestrator made with its own review step. A fix, a follow-up and a review a plan step made are steps of another task's plan, never the first review of a label.
const own = (t) => !!t && !t.repairs && !t.follows_up && t.policy_made !== true;
const labelOfTask = (t) => (own(t) ? labelOf(parsePlan(t.policy)) : null);
const labelsOfTask = (t) => (own(t) ? labelsOf(parsePlan(t.policy)) : []);

// A list of review steps in which a label already has its reviewer and another entry names that same worker: both entries would be that one worker, which is not two opinions.
// Refused at the create or amend with the way on; a label that has no reviewer yet is met at the step (an exception, run/policy-steps-run.cjs). `plan`: the resolved plan.
function refuseClash(store, runId, plan) {
  const es = require('./review-entries.cjs').entries(plan && plan.review);
  if (es.length < 2) return;
  const served = serving(store, runId);
  es.forEach((e, i) => {
    const w = typeof e.share === 'string' && served.has(e.share) ? served.get(e.share).worker : null;
    const j = w ? es.findIndex((o, n) => n !== i && (o.worker === w || (o.spawn && o.spawn.worker_id === w))) : -1;
    if (j >= 0) throw require('./errors.cjs').err('E_ARGS', `policy.review[${i}] share ${e.share} is already served by ${w}, whom policy.review[${j}] names: one worker is never two of a work's reviews, so name another reviewer in one of them or drop an entry`, { field: `policy.review[${i}]` });
  });
}

// -> Map label -> { worker, outcome } from review claims (oldest first by seq): the lowest-seq claim made under that label (the claim's own `share`, so an amend of a
// plan later changes nothing) that is `started` or `done` and names a worker. `started`: the reviewer is being spawned now; `done`: it exists.
function fromSteps(steps, step = 'review') { // `step`: 'build' reads a builder label's claims (build-share.cjs); a label belongs to one step, so one name for a build and a review is two workers
  const out = new Map();
  const list = [...(steps || [])].filter((s) => s && s.step === step && s.share && s.worker_id && (s.outcome === 'done' || s.outcome === 'started')).sort((a, b) => Number(a.seq) - Number(b.seq));
  for (const s of list) if (!out.has(s.share)) out.set(s.share, { worker: s.worker_id, outcome: s.outcome });
  return out;
}

// The run's labels as the store has them: Map label -> { worker, outcome }; empty when no review claim carries a label.
function serving(store, runId, step = 'review') {
  if (!runId) return new Map();
  let steps;
  try { steps = store.p('SELECT seq, step, outcome, worker_id, share FROM policy_step WHERE run_id = ? AND step = ? AND share IS NOT NULL ORDER BY seq').all(runId, step); } catch (e) { if (/no such column/i.test(String(e && e.message))) return new Map(); throw e; }
  return fromSteps(steps, step);
}

// Pure: of the review candidates a pass built, one per label may spawn the label's reviewer, the lowest trigger seq; the others wait for it (the next pass hands them to it).
// `spawning`: label -> the candidate kept; `out`: the pass's candidate list. Pushes the candidate, or not.
function admit(spawning, label, cand, out) {
  if (!label) { out.push(cand); return; }
  const prev = spawning.get(label);
  if (!prev) { spawning.set(label, cand); out.push(cand); return; }
  if (cand.trigger.seq < prev.trigger.seq) { out[out.indexOf(prev)] = cand; spawning.set(label, cand); }
}

module.exports = { labelOf, labelsOf, labelOfTask, labelsOfTask, fromSteps, serving, admit, refuseClash };
