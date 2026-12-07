'use strict';
// policy-merge-batch.cjs - the plan's held merges that are due in one pass, merged by ONE integration.merge call and checked once on the merged head. Each member is one
// work's integrate step with its own claim; the call is made under the first member's claim. -> one outcome per member, each the outcome the single step
// (policy-steps-run.cjs integrate) gives that work in the same position, so a batch of one is that step itself and a work the call did not reach is retaken.
// The core merges the tasks in order, stops at the first conflict or failure and keeps what landed before it (methods-integration.cjs).

const STEPS = require('./policy-steps-run.cjs');
const RF = require('./policy-rounds.cjs');
const { planOf } = require('./policy-due.cjs');

const REFUSED_BEFORE_WRITE = new Set(['E_PRECONDITION', 'E_WORKER_LIVE', 'E_NOT_FOUND']); // the core refused the whole call before it wrote a row

const busy = (e) => !!(e && e.code === 'E_BUSY' && e.detail && (e.detail.running_integration || /^integrate:/.test(String(e.detail.key || ''))));
const busyText = (e) => `E_NOT_NOW: integration ${(e.detail && e.detail.running_integration) || 'into the run branch'} is already running; the claim is reopened and the step retaken once it ends`;
const notReached = (at) => ({ outcome: 'skipped', error: `E_NOT_NOW: not merged: the merge stopped at ${at}; the claim is reopened and the step retaken` });

// The member's own re-read at merge time, as the single step does it: a reason it is no longer a done, held, unmerged work, or null.
function staleText(c, cur) {
  return cur.state !== 'done' || !cur.review || cur.review.state !== 'holds' || (cur.integration && cur.integration.state === 'merged' && !c.retry) ? `${c.task_id} is no longer a done, held, unmerged task` : null;
}

// A retry for merged work that ends without its fix on the branch: the id left, or null (as the single step reads it).
async function unlanded(c, row, core) {
  if (!c.retry || row.state === 'failed' || row.state === 'conflict' || row.passed === false) return null;
  for (const id of c.task_ids.filter((t) => t !== c.task_id)) { const t = await core.task.get({ task_id: id }); if (t && t.integration && t.integration.state !== 'merged') return id; }
  return null;
}

async function run(members, envOf) {
  const res = new Map(); // member -> its outcome
  const live = [];
  for (const c of members) {
    try {
      const why = staleText(c, await envOf(c).core.task.get({ task_id: c.task_id }));
      if (why) res.set(c, { outcome: 'skipped', error: why }); else live.push(c);
    } catch (e) { res.set(c, STEPS.exception(STEPS.errText(e))); }
  }
  const done = () => members.map((c) => ({ c, res: res.get(c) }));
  if (live.length === 1) { res.set(live[0], await STEPS.run(live[0], envOf(live[0]))); return done(); }
  if (live.length === 0) return done();
  const all = (o) => { for (const c of live) res.set(c, o); return done(); };
  let row;
  try { row = await envOf(live[0]).core.integration.merge({ task_ids: [...new Set(live.flatMap((c) => c.task_ids))] }); } catch (e) {
    if (busy(e)) return all({ outcome: 'skipped', error: busyText(e) });
    if (e && REFUSED_BEFORE_WRITE.has(e.code)) { // one work's refusal does not hold the others: each is merged alone, as a single step would
      for (const c of live) res.set(c, await STEPS.run(c, envOf(c)));
      return done();
    }
    return all(STEPS.exception(STEPS.errText(e))); // a lost call or an outcome unknown: never run again
  }
  const ref = `integration:${row.id}`;
  const core = envOf(live[0]).core;
  const ok = { outcome: 'done', row_ref: ref };
  const stopAt = (row.conflict && row.conflict.task_id) || (row.error && row.error.task_id) || null;
  const at = stopAt ? live.findIndex((c) => c.task_ids.includes(stopAt)) : -1; // the member whose unit holds the task the call stopped on
  const failedText = `integration ${row.id} failed${row.error ? `: ${String(row.error.message || row.error).slice(0, 200)}` : ''}`;
  if (row.existing === true) {
    for (const c of live) { const left = await unlanded(c, row, core); res.set(c, left ? STEPS.exception(`integration ${row.id} did not land ${left}; merge it by hand`, ref) : { outcome: row.superseded === true ? 'superseded' : 'done', row_ref: ref }); }
  } else if (row.state === 'conflict' || (row.state === 'failed' && at >= 0)) {
    live.forEach((c, i) => res.set(c, at < 0 || i < at || (i === at && row.state === 'conflict') ? ok : i === at ? STEPS.exception(failedText, ref) : notReached(`${row.state === 'conflict' ? 'a conflict' : 'a failure'} on ${stopAt}`)));
  } else if (row.state === 'failed') {
    return all(STEPS.exception(failedText, ref));
  } else if (row.passed === false) { // the plan's fix step takes the failed checks as a round, but only of the task whose check failed
    const byId = new Map((((await core.task.list({})) || {}).tasks || []).map((t) => [t.id, t]));
    const blamed = RF.failedTask(row, Array.isArray(row.task_ids) ? row.task_ids : live[0].task_ids);
    const carried = !!RF.fixingPlan(byId.get(blamed), (t) => planOf(t, byId));
    const from = Math.max(0, live.findIndex((c) => c.task_ids.includes(blamed))); // as one merge per work would end: a work merged onto the red head is the exception too, the ones before the blamed one are not (a blamed task landed by an earlier call: every member)
    live.forEach((c, i) => res.set(c, carried || i < from ? ok : STEPS.exception(c.fixable ? `E_RED_HEAD: ${row.id} ${String(row.head_sha || '').slice(0, 7)} ${blamed}` : `integration ${row.id} checks failed`, ref)));
  } else {
    for (const c of live) { const left = await unlanded(c, row, core); res.set(c, left ? STEPS.exception(`integration ${row.id} did not land ${left}; merge it by hand`, ref) : ok); }
  }
  return done();
}

module.exports = { run };
