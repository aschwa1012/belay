'use strict';
// review-notice.cjs — what task_create says of a review made by hand of a work whose plan LISTS reviewers: whether it fills a listed reviewer's entry or is an additional review, and how
// many reviews the work then needs to hold. The count comes from the functions the plan's steps and the floor use (run/review-panel.cjs reviewItems, stepOwed), over the rows and the run's
// step log, so the notice states the number the work will actually need in every order (before the steps ran, after, with the review naming a listed worker or not). Pure but for its reads.


const nameOf = (e) => e.worker || (e.spawn && (e.spawn.worker_id || `a spawned ${e.spawn.agent_type}`)) || '?';

// `work`: the work's row; `listed`: its plan's entries (two or more); `others`: its live reviews (rows); `fresh`: the new review's own fields ({ policy }).
function listNotice(E, caller, work, listed, others, fresh) {
  const RP = require('../run/review-panel.cjs');
  const made = require('./policy-stamp.cjs').policyMadeIds(E.store);
  const holderOf = (t) => ((E.store.p('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(t.id) || {}).holder) || null;
  const view = (t) => ({ ...t, policy_made: made.has(t.id), lease: holderOf(t) ? { holder: holderOf(t) } : null });
  const steps = E.store.p("SELECT * FROM policy_step WHERE run_id = ? AND step = 'review'").all(caller.run_id);
  const plan = { review: listed };
  const mine = others.map(view);
  const fill = { id: '(new)', acceptance: { verdict: true }, policy: fresh.policy || null, depends_on: [work.id], policy_made: false, lease: null, handoff: null };
  const owed = (m) => RP.reviewItems(work, plan, [], m, 0, steps).filter(RP.stepOwed);
  const before = mine.length + owed(mine).length;
  const after = mine.length + 1 + owed([...mine, fill]).length;
  const open = owed([...mine, fill]).map((it) => RP.namedBy(it.cfg)).filter(Boolean); // listed reviewers whose entry still has no review: a review assigned to one fills it
  const names = listed.map(nameOf).join(', ');
  const who = require('./review-made.cjs').intendedWorker(fill);
  const what = after === before ? `this review fills ${who}'s entry, so the work needs ${after} reviews to hold` : `this review is an additional one, so the work needs ${after} reviews to hold${open.length ? ` (${after - 1} if you assign it to ${open.join(' or ')}, whose entry it then fills)` : ''}`;
  return `task ${work.id}'s plan lists ${listed.length} reviewers (${names}): ${what}`;
}

module.exports = { listNotice };
