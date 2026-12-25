'use strict';
// explain.cjs — why a task is halted and what lifts it NOW: the one place the stall wake's lift words (stall-quiet.cjs) and the wait reason of a halted task
// (gate-facts.cjs) come from. A halt is lifted by an act of the orchestrator that the core permits for the task in its state, so the answer is a table of
// acts per exception kind, per whose task the exception is answered on (`self`, the `fix` or the `review` filed under a root work) and per state of that
// task. Every cell is established against the real core by tests/run/explain-lifts.test.cjs (cells in explain-cells.cjs: for each act, whether the core
// accepted it and whether policy-wakes.cjs derive then read the halt as lifted); a state the table has no cell for says that belay can name none, never a guess.
// Not in the table, because no real-core cell reaches it: E3 in any state (phrase gives it the conflict fix, whatever the state), E1 and E5 and E6 outside their one state,
// a task `assigned` (an assign answers most halts), a done and merged task under any exception but an escalation or an E8 (a stopped builder of a red merged head), and a passing merge as the lift of an E8 of a merge-side step.

const PW = require('./policy-wakes.cjs');

// The acts, as the few words of a lift (the wake's cap is 221 bytes, ids and all).
const ACT = {
  reassign: 're-assign',
  cancel: 'cancel',
  evaluate: 'evaluate to done',
  amend_acceptance: 'acceptance amend',
  amend_plan: 'plan amend',
  fix: 'a fix_from_review',
  review: 'a review',
};
const ON_TASK = new Set(['reassign', 'cancel', 'evaluate', 'amend_acceptance']); // acts made on the task the halt is answered on (the fix or review for an escalation filed under its root)
const ALL5 = ['reassign', 'cancel', 'evaluate', 'amend_acceptance', 'amend_plan'];

// `kind/via/state` -> the acts that lift the halt there (tests/run/explain-lifts.test.cjs holds each cell against the real core).
const TABLE = {
  'escalation/self/released': ALL5,
  'escalation/self/done': ['amend_plan'],
  'escalation/self/merged': ['amend_plan'],
  'escalation/fix/released': ALL5,
  'escalation/fix/done': ['amend_plan'],
  'escalation/review/released': ['reassign', 'cancel', 'amend_plan'],
  'escalation/review/done': ['amend_plan'],
  'E1/self/open': ['reassign', 'cancel'],
  'E1/self/done': ['amend_plan'],
  'E2/self/released': ALL5,
  'E2/self/done': ['amend_plan', 'fix'],
  'E5/self/released': ALL5,
  'E6/self/released': ALL5,
  'E7/self/done': ['amend_plan', 'review'],
  'E8/self/open': ['reassign', 'cancel', 'amend_plan', 'review'],
  'E8/self/released': ['reassign', 'cancel', 'amend_plan', 'review'],
  'E8/self/done': ['amend_plan', 'fix', 'review'],
  'E8/self/merged': ['amend_plan', 'review'],
};

const mergedOf = (origin) => origin.state === 'done' && !!origin.integration && origin.integration.state === 'merged';
const cellOf = (h) => `${h.kind}/${h.via || 'self'}/${h.merged ? 'merged' : h.state}`; // a done and merged task is a state of its own
// null: not known, it depends. A fix made with fix_from_review needs a refuted review of the work with a round left (the core refuses it otherwise), so it is named only then.
// An E2 on done work is answered by a fix while no declared hard cap is spent (the soft limit does not refuse one); an E8 by a fix only while the refuting review has a round left.
// A plan amend lifts the halt of a failed step, but a step whose claim is keyed by a row the amend does not write (the fix step: the review row; fix_checks: the
// integration row) is never taken again, so the amend is an exit that leads nowhere there and the words leave it out (`h.step`: the failed step of an E8).
// A review lifts that halt as well, and moves nothing: one that holds leaves the work refuted (or the merged head red), one that refutes leads to the same fix step
// with the same stopped builder. So after such a step the words name the one act that gets the work fixed, and neither the amend nor a review.
// The merge-side steps are the same: fix_conflict is keyed by the conflicting integration row and integrate by the review row, so an amend retakes neither.
const NO_RETAKE = new Set(['fix', 'fix_checks', 'fix_conflict', 'integrate']);
const spent = (h) => h.kind === 'E8' && h.state === 'done' && NO_RETAKE.has(h.step);
const canFix = (h) => h.fixable === true; // a refuted review and no declared hard cap spent: fix_from_review with worker_id is accepted (past the soft limit and on merged work too)
const liftsOf = (h) => {
  if (h.merge) return null; // an E2 a merge made: no act of the table lifts it (mergeExit below)
  const a = TABLE[cellOf(h)];
  if (!a) return null;
  if (spent(h) && (h.step !== 'fix' || canFix(h))) return h.step === 'fix' ? ['fix'] : h.step === 'integrate' ? ['review'] : []; // a failed fix step with no fix left to make keeps the cell's words below
  return a.filter((x) => (x !== 'fix' || (h.kind === 'E2' ? h.fixable === true : h.refuted === true)) && !(x === 'amend_plan' && (spent(h) || h.planAmended === true))); // `planAmended` (amend-halts.cjs): a plan amend was just made on this task and the halt still stands
};
// The exit after each such step, in the wake's few words. After a failed fix step nothing assigns a fix made without a worker, so the fix names one; after a failed
// fix_checks the exit is a repair task made by hand (task_create with repairs: it lifts the halt as any fix of the work the orchestrator makes does), which no
// step assigns, so the assign is named with it. After a failed fix_conflict it is the conflict fix src/core/api.md documents: a repair in the conflicting task's
// own tree, assigned, which merges the run's branch there and resolves, then a merge of the task and its done fixes (mergeExit below). After a failed integrate, a merge the orchestrator makes itself
// once the cause is gone; a new review of the work that holds is a new trigger, so the plan merges it then.
const STEP_EXIT = { fix: 'fix_from_review with worker_id', fix_checks: 'task_create repairs, then task_assign', fix_conflict: 'task_create repairs+tree_of, task_assign, integrate task + done fixes', integrate: 'integrate, or a review' };
const wordOf = (a, h) => (a === 'amend_plan' && h.via ? 'plan amend (root work)' : ACT[a]);

// Every halt that is active in the derived exceptions `exs` (PW.derive's): { task (the root the halt is filed under), kind, step (an E8's failed step), state (of the task it is answered on), merged, on (the id of the fix or review an
// escalation is answered on, else null), via (`fix`, `review` or null) }. `tasks`: the run's and the store's task rows; a cancelled or other run's task is left out.
function halts(exs, tasks, runId) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = [], seen = new Set();
  for (const e of exs) {
    const t = byId.get(e.task_id);
    if (!PW.HALTING.has(e.exception) || e.lifted || !t || t.run_id !== runId || t.state === 'cancelled' || seen.has(`${t.id} ${e.exception}`)) continue;
    seen.add(`${t.id} ${e.exception}`);
    const fixes = tasks.filter((x) => x.repairs && x.state === 'done' && x.id !== t.id && PW.rootOf(x, byId).id === t.id).map((x) => x.id); // the done fixes of the work: a merge that lifts its halt names them too
    const origin = e.exception === 'escalation' && e.detail && e.detail.task && byId.get(e.detail.task) ? byId.get(e.detail.task) : t; // an escalation is answered on the task that escalated (a fix, a review), not on its root
    const via = origin === t ? null : origin.repairs ? 'fix' : origin.acceptance && origin.acceptance.verdict === true ? 'review' : 'fix';
    out.push({ task: t.id, fixes, kind: e.exception, step: e.exception === 'E8' ? e.field : null, state: origin.state, merged: mergedOf(origin), fixable: !!t.review && t.review.state === 'refuted' && (t.review.fix_hard_cap_left == null || t.review.fix_hard_cap_left > 0), refuted: !!t.review && t.review.state === 'refuted' && t.review.rounds_left !== 0, capped: !!t.review && t.review.state === 'refuted' && t.review.fix_hard_cap_left != null && t.review.fix_hard_cap_left <= 0, on: origin !== t ? origin.id : null, via, capSpent: !!t.review && t.review.fix_hard_cap_left != null && t.review.fix_hard_cap_left <= 0, noTree: !(origin.worktree && origin.worktree.path && !origin.worktree.removed_at), ...(e.exception === 'E8' && /^E_RED_HEAD/.test(String((e.detail && e.detail.error) || '')) ? { redHead: true, ...(/ default_timeout( run)?$/.test(e.detail.error) ? { timeOnly: / run$/.test(e.detail.error) ? 'run' : 'task' } : {}) } : {}), ...(e.detail && e.detail.no_start ? { noStart: e.detail.failed_since ? 'failed' : e.detail.merge ? 'merge' : e.detail.run_level ? 'run' : 'task' } : {}), ...(e.exception === 'E2' && e.trigger && e.trigger.table === 'integration' ? { merge: e.detail && e.detail.conflict ? 'conflict' : 'checks', ...(e.detail && e.detail.time_only ? { timeOnly: e.detail.time_only } : {}) } : {}) });
  }
  return out.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : a.kind < b.kind ? -1 : 1));
}

const TREE_GONE = 'its tree is removed, so the conflict fix (tree_of) is refused'; // task_create tree_of is E_PRECONDITION; no remedy is claimed (a hand merge can land a commit nobody evaluated)
// An E2 a merge made (`h.merge`: the conflict bound, or merge checks that failed with no round left): only a later merge that carries the task lifts it, never a plan
// amend, so the words are the repair made by hand and the merge after it. The repair is worked in the task's own tree (tree_of), where its builder merges the run's branch;
// for failed checks, with that tree removed, in one cut from the run's branch. A repair with no tree has no branch to integrate. The merge names the task, its
// earlier fixes and the repair: with the repair alone from the task's tree the row does not name the task, with the task alone a repair on a branch of its own is left out, and
// after a spent round a failed check of the run is held against the last id of that merge, an earlier fix, which the row then has to name (policy-rounds.cjs failedTask, mergeAction).
// Only done fixes: integrate refuses a call that names a cancelled or unfinished one.
// Past a declared hard cap the core refuses a task with `repairs`; the cap is the user's limit, so the words send the reader to the user and name no way round it.
// When belay's default time limit is all that made the merge red (`h.timeOnly`), a repair changes nothing: the same limit stops the check again. The way is a longer limit
// (failure-words.cjs TIME_WAY), which needs no repair, so neither the hard cap nor a removed tree matters.
const moreTime = (h) => `lifted by ${require('./failure-words.cjs').TIME_WAY[h.timeOnly]}`;
// `exact`: the reader has room for the ids of the tasks to integrate (task_list, the answer to an amend). The stall wake has 82 bytes for the words beside one uuid.
const landWords = (h) => `integrate ${[h.task, ...(h.fixes || [])].join(', ')} and the repair`;
const treeRepair = (h, exact) => (exact ? `lifted by task_create repairs+tree_of, task_assign, ${landWords(h)}` : `lifted by ${STEP_EXIT.fix_conflict}`);
function mergeExit(h, exact) {
  if (h.timeOnly) return moreTime(h);
  if (h.capSpent) return "the user's fix_hard_cap is spent: ask the user";
  if (!h.noTree) return treeRepair(h, exact);
  if (h.merge === 'conflict') return TREE_GONE;
  return `lifted by task_create repairs+worktree=run branch, ${exact ? `task_assign, ${landWords(h)}` : 'assign, integrate it+done fixes'}`; // the short form fills the 82 bytes
}
const UNKNOWN = 'belay can name no act that lifts it'; // a halt the table has no cell for: no wake names a lift either, so the words do not send the reader to one
const orList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}` : xs[0]);
// The words for one halt's lifts: "lifted by re-assign or cancel, or plan amend". The acts made on the task itself come first as one group (named `(the fix)` when the
// halt is answered on a fix or review filed under its root), then the plan amend (of the root work when so filed), a fix and a review.
// A check whose command cannot start (core/check-start.cjs): other acts lift the halt too, but the same check stops the next evaluation, so the words name the one that helps.
// `failed`: the merge check was replaced and the new one failed in the orchestrator's own merge, so what is left is a repair no step of the plan makes, as for any head nothing fixes.
const HEAD_REPAIR = 'lifted by an integrate that passes with it: task_create tree_of it, task_assign, then integrate';
const NO_START_EXIT = {
  task: 'lifted by an acceptance amend to a command that can start, then task_evaluate',
  run: 'lifted by task_evaluate, once merge_checks (locked: ask the user) can start',
  merge: 'lifted by an integrate that passes, once merge_checks (locked: ask the user) can start',
  failed: HEAD_REPAIR,
};
function phrase(h, exact = false) {
  if (h.noStart) return NO_START_EXIT[h.noStart];
  if (h.kind === 'E3' && !h.via) { // a conflict no step fixes: the conflict fix (a plan amend retakes nothing, tests/run/merge-step-exits.test.cjs), where task_create can make it
    if (h.noTree) return TREE_GONE;
    if (h.capSpent) return 'lifted by adding fix: builder to its plan'; // task_create with repairs is E_FIX_ROUNDS (fix hard cap spent); the plan's own conflict fix is no fix round
    return treeRepair(h, exact);
  }
  if (h.merge) return mergeExit(h, exact);
  const acts = liftsOf(h);
  if (!acts) return UNKNOWN;
  if (h.timeOnly) return moreTime(h);
  if (h.redHead) return HEAD_REPAIR; // a head nothing fixes: only a later passing merge that carries the task answers it
  if (spent(h) && (h.step !== 'fix' || acts.includes('fix'))) return `lifted by ${STEP_EXIT[h.step]}`;
  const on = acts.filter((a) => ON_TASK.has(a)).map((a) => ACT[a]);
  const items = [...(on.length ? [`${orList(on)}${h.via ? ` (the ${h.via})` : ''}`] : []), ...acts.filter((a) => !ON_TASK.has(a)).map((a) => wordOf(a, h))];
  // A declared fix hard cap that is spent: the amend lifts the halt and nothing can follow it, since the core refuses every fix task for the work (fix_from_review and task_create with repairs alike).
  // No act of the orchestrator's moves the work then, so the words send the question to the user.
  const dead = h.kind === 'E2' && h.capped === true ? '; no fix can be made (hard cap spent): ask the user' : '';
  if (!items.length) return `this amend does not lift it${dead}`; // only after a plan amend that was the one act the table holds
  return `lifted by ${items.length > 2 ? `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}` : items.length === 2 ? `${items[0]}, or ${items[1]}` : items[0]}${dead}`;
}
// The lift words for a list of halts: one phrase when they agree, else each phrase under the kinds it holds for.
function liftWords(hs, exact = false) {
  const by = new Map();
  for (const h of hs) { const p = phrase(h, exact); if (!by.has(p)) by.set(p, []); const k = by.get(p); if (!k.includes(h.kind)) k.push(h.kind); }
  if (by.size === 1) return [...by.keys()][0];
  return [...by].map(([p, ks]) => `${ks.join('/')} ${p}`).join('; ');
}

// The wait reason of a task the plan takes no step for (task_list's blocked_by, code `halted`): the halts that cover it, and what lifts them.
const reason = (hs) => `halted by ${hs.map((h) => `${h.kind} on ${h.task}${h.on ? ` (${h.via} ${h.on})` : ''}${h.state === 'done' ? ' (done)' : ''}`).join(', ') || 'an exception'}: ${hs.length ? liftWords(hs, true) : UNKNOWN}; the plan takes no step for it while that stands`;

// The exit words of an escalation wake, written when the hand-back lands, while the task's state may change at once (the release evaluation passes and it is done). So the words are
// true in every state it can reach: the acts that lift it in EVERY cell of the table for its kind of task (a plan amend, of the root work's plan for a fix or review) come first, and the acts that lift it
// only while it is still handed back (released) follow, named as holding then. `nonself`: a fix or review filed under its root work, whose kind the wake does not tell: only the acts both lift are named.
const SHORT = { reassign: 're-assign', cancel: 'cancel', evaluate: 'evaluate to done', amend_acceptance: 'acceptance amend', amend_plan: 'plan amend' };
function escalationActs(nonself) {
  const cells = (nonself ? ['fix', 'review'] : ['self']).map((v) => Object.keys(TABLE).filter((k) => k.startsWith(`escalation/${v}/`)).map((k) => TABLE[k]));
  const states = cells.reduce((a, b) => a.concat(b), []);
  const always = ALL5.filter((a) => states.every((c) => c.includes(a)));
  const handed = ALL5.filter((a) => !always.includes(a) && cells.every((per) => per[0].includes(a))); // per[0] is the released cell of each kind of task: the state where the hand-back still stands
  return { always, handed };
}
// The wake's exit sentences, longest first (the quoted reason gives way before these do). `planTask`: the id of the task whose plan the amend is made on, named when the
// wake has room for it; without it the words still say whose plan it is (this task's, or the root work's).
function escalationExits(nonself, planTask = null) {
  const { always, handed } = escalationActs(nonself);
  const a = planTask ? `a plan amend of ${planTask}` : nonself ? "an amend of the root work's plan" : 'a plan amend of this task';
  const as = planTask ? `plan amend of ${planTask}` : nonself ? 'root plan amend' : 'own plan amend';
  const h = orList(handed.map((x) => SHORT[x]));
  const so = handed.length > 1 ? 'so do' : 'so does';
  if (!always.length) return [UNKNOWN];
  return [
    `Halted: ${a} lifts it in any state; while handed back, ${so} ${h}. A message alone lifts nothing.`,
    `Halted: ${a} lifts it in any state; while handed back, ${so} ${h}.`,
    `Halted: ${as} lifts it; while handed back, ${so} ${h}.`,
    `Halted: ${as}, or while handed back ${h}.`,
    ...(handed.length > 2 ? [`Halted: ${as}, or while handed back ${orList(handed.slice(0, 2).map((x) => SHORT[x]))}.`] : []), // the two acts every kind of task has
  ];
}

module.exports = { escalationExits, escalationActs, reason, halts, liftsOf, liftWords, phrase, cellOf, TABLE, ACT, UNKNOWN };
