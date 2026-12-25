'use strict';
// amend-halts.cjs — what task_create's answer to an amend says when a halt still stands on the task's work afterwards: which task, and what lifts its halt. An amend
// of a parent's plan is accepted and does nothing for the halt of its follow-up, an acceptance amend does nothing for a failed step of the task itself, and one that
// lifts one halt can leave another, so the answer says it. Information only: the amend stands as written. The work is a task, its fixes, its follow-ups and their
// fixes, and for a review the works it judges. Reads only, through the readers' own rows and derivation (row-facts.cjs, policy-wakes.cjs, explain.cjs); a read that
// fails says nothing, since "lifted no halt" would be a guess.

const SHOWN = 3; // halts named; the rest are counted

// The active halts on the work the task belongs to, its own included, or null when the rows cannot be read. A run with no plan halts nothing.
async function haltsOf({ call, runId }, taskId) {
  const run = ((await call('run.get', {})) || {}).run;
  const light = run && await require('../run/row-facts.cjs').readLight({ call, runId, run });
  if (!light) return null;
  if (!light.tasks.some((t) => t.run_id === runId && t.policy)) return [];
  const snap = await require('../run/gate-facts.cjs').extend(light, call);
  if (snap.revisionsFailed) return null; // an amend could not be seen as lifting anything
  const byId = new Map(snap.tasks.map((t) => [t.id, t])), x = byId.get(taskId);
  if (!x) return null;
  const PW = require('../run/policy-wakes.cjs');
  const workOf = (id) => require('../run/review-neighbours.cjs').rootOf(id, byId);
  const works = new Set((x.acceptance && x.acceptance.verdict === true ? x.depends_on || [] : [x.id]).map(workOf));
  const active = PW.derive(snap).filter((e) => !PW.finishedE1(e, byId.get(e.task_id), snap.tasks)); // finished work owes no step: no halt to answer, as the done wake and the stall check read it
  return require('../run/explain.cjs').halts(active, snap.tasks, runId).filter((h) => works.has(workOf(h.task)));
}
const quiet = (p) => p.catch(() => null);
const list = (xs) => `${xs.slice(0, SHOWN).join(', ')}${xs.length > SHOWN ? `, and ${xs.length - SHOWN} more` : ''}`;

// Runs the amend (`write`) between two readings. -> its row, with `still_halted` when a halt stood on the work before and one stands after: what the amend lifted, and
// what still stands. `planAmended`: the amend carried a policy, so the same plan amend is not named as the lift of a halt it has just left standing on that task.
// The second reading is made only when the first found a halt: an ordinary amend costs one.
async function around(ctx, taskId, planAmended, write) {
  const keyOf = (h) => `${h.task} ${h.kind} ${h.on}`, nameOf = (h) => `${h.kind}${h.on ? ` from ${h.on}` : ''}`;
  const before = await quiet(haltsOf(ctx, taskId));
  const row = await write();
  const left = before && before.length ? await quiet(haltsOf(ctx, taskId)) : null;
  if (!left || !left.length) return row;
  const standing = new Set(left.map(keyOf)), lifted = before.filter((h) => !standing.has(keyOf(h)));
  const did = lifted.length ? `lifted ${list(lifted.map((h) => `${nameOf(h)} on ${h.task}`))}` : 'lifted no halt';
  const said = list(left.map((h) => `${h.task} (${nameOf(h)}; ${require('../run/explain.cjs').phrase({ ...h, planAmended: planAmended && h.task === taskId }, true)})`));
  return { ...row, still_halted: `this amend of ${taskId} ${did}; still halted: ${said}` };
}

module.exports = { around };
