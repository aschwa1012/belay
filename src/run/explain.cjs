'use strict';
// explain.cjs — why a task is halted and what lifts it NOW: the one place the stall wake's lift words (stall-quiet.cjs) and the wait reason of a halted task
// (gate-facts.cjs) come from. A halt is lifted by an act of the orchestrator that the core permits for the task in its state, so the answer is a table of
// acts per exception kind, per whose task the exception is answered on (`self`, the `fix` or the `review` filed under a root work) and per state of that
// task. Every cell is established against the real core by tests/run/explain-lifts.test.cjs (cells in explain-cells.cjs: for each act, whether the core
// accepted it and whether policy-wakes.cjs derive then read the halt as lifted); a state the table has no cell for says that what lifts it depends, never a guess.
// Not in the table, because no real-core cell reaches it: E3 in any state (a conflict is answered as its wake says), E1 and E5 and E6 outside their one state,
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
const liftsOf = (h) => { const a = TABLE[cellOf(h)]; return a ? a.filter((x) => x !== 'fix' || (h.kind === 'E2' ? h.fixable === true : h.refuted === true)) : null; };

// Every halt that is active in the derived exceptions `exs` (PW.derive's): { task (the root the halt is filed under), kind, state (of the task it is answered on), merged, on (the id of the fix or review an
// escalation is answered on, else null), via (`fix`, `review` or null) }. `tasks`: the run's and the store's task rows; a cancelled or other run's task is left out.
function halts(exs, tasks, runId) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = [], seen = new Set();
  for (const e of exs) {
    const t = byId.get(e.task_id);
    if (!PW.HALTING.has(e.exception) || e.lifted || !t || t.run_id !== runId || t.state === 'cancelled' || seen.has(`${t.id} ${e.exception}`)) continue;
    seen.add(`${t.id} ${e.exception}`);
    const origin = e.exception === 'escalation' && e.detail && e.detail.task && byId.get(e.detail.task) ? byId.get(e.detail.task) : t; // an escalation is answered on the task that escalated (a fix, a review), not on its root
    const via = origin === t ? null : origin.repairs ? 'fix' : origin.acceptance && origin.acceptance.verdict === true ? 'review' : 'fix';
    out.push({ task: t.id, kind: e.exception, state: origin.state, merged: mergedOf(origin), fixable: !!t.review && t.review.state === 'refuted' && (t.review.fix_hard_cap_left == null || t.review.fix_hard_cap_left > 0), refuted: !!t.review && t.review.state === 'refuted' && t.review.rounds_left !== 0, on: origin !== t ? origin.id : null, via });
  }
  return out.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : a.kind < b.kind ? -1 : 1));
}

const UNKNOWN = 'what lifts it depends on the exception: its wake says';
const orList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}` : xs[0]);
// The words for one halt's lifts: "lifted by re-assign or cancel, or plan amend". The acts made on the task itself come first as one group (named `(the fix)` when the
// halt is answered on a fix or review filed under its root), then the plan amend (of the root work when so filed), a fix and a review.
function phrase(h) {
  const acts = liftsOf(h);
  if (!acts) return UNKNOWN;
  const on = acts.filter((a) => ON_TASK.has(a)).map((a) => ACT[a]);
  const items = [...(on.length ? [`${orList(on)}${h.via ? ` (the ${h.via})` : ''}`] : []), ...acts.filter((a) => !ON_TASK.has(a)).map((a) => (a === 'amend_plan' && h.via ? 'plan amend (root work)' : ACT[a]))];
  return `lifted by ${items.length > 2 ? `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}` : items.length === 2 ? `${items[0]}, or ${items[1]}` : items[0]}`;
}
// The lift words for a list of halts: one phrase when they agree, else each phrase under the kinds it holds for.
function liftWords(hs) {
  const by = new Map();
  for (const h of hs) { const p = phrase(h); if (!by.has(p)) by.set(p, []); const k = by.get(p); if (!k.includes(h.kind)) k.push(h.kind); }
  if (by.size === 1) return [...by.keys()][0];
  return [...by].map(([p, ks]) => `${ks.join('/')} ${p}`).join('; ');
}

// The wait reason of a task the plan takes no step for (task_list's blocked_by, code `halted`): the halts that cover it, and what lifts them.
const reason = (hs) => `halted by ${hs.map((h) => `${h.kind} on ${h.task}${h.on ? ` (${h.via} ${h.on})` : ''}${h.state === 'done' ? ' (done)' : ''}`).join(', ') || 'an exception'}: ${hs.length ? liftWords(hs) : UNKNOWN}; the plan takes no step for it while that stands`;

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
// The wake's exit sentences, longest first (the quoted reason gives way before these do).
function escalationExits(nonself) {
  const { always, handed } = escalationActs(nonself);
  const a = nonself ? "an amend of the root work's plan" : 'a plan amend', as = nonself ? 'root plan amend' : 'plan amend';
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
