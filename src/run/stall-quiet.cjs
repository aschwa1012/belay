'use strict';
// stall-quiet.cjs — the stall wake's time-based reading (stall-wake.cjs): a run that is not done, has nothing moving and owes the orchestrator something.
// Every part is a process or store fact, none a worker's word (invariant 4):
//   waiting  is not moving: a step held on a temporary refusal is retaken on every tick and its row reads `started` while it is, but a claim reopened from such a wait
//            carries the wait's text in `retake_of` (core policy.claim), so a retake of a wait is told from a first take by the row. A task assigned to the worker that
//            holds the tree such a step waits for is not moving either (that holder is what the step waits on; a worker really mid-turn still moves the run).
//   moving   a worker of the run mid-turn (wake.cjs isMidTurn), a release evaluation out (`seen.pending`, `held`) or a handed-back task whose
//            evaluation has not landed, a task assigned to a worker (its lease is held), a policy step started, an integration merging (not stale),
//            or a plan step due that is not waiting on E_NOT_NOW. Any one of these and the run is not quiet.
//   owed     what is left once nothing moves, from the task rows and the plan's own reading of them (policy-carried.cjs carriage, the one the stalled
//            wake after a hand-back uses): the open tasks and the handed-back ones nobody is assigned to, and not halted by an exception still
//            unanswered; the done work whose plan merges it on hold (`integrate: on_hold`) and that is not merged (or is merged and red) while no
//            step is due for it and no review or fix round is at work on it, a red branch no round carries included; a step due that has
//            answered E_NOT_NOW. Nothing owed (no tasks, or everything done and merged, or work only waiting on a reviewer's lease) is a run rightly idle.
// `fingerprint` is the run's rows (task, integration and step versions, a started or E_NOT_NOW step counted by its seq alone, since a retake flips its
// outcome back and forth): a change is the run having moved.

const { carriage, evalPending, mine } = require('./policy-carried.cjs');
const PW = require('./policy-wakes.cjs');
const SM = require('./stall-moving.cjs');

const STALL_WAKE_MS = 120000; // the idle reminder's threshold (idle-remind.cjs)
const thresholdMs = () => {
  const n = Number(process.env.BELAY_STALL_WAKE_MS);
  return process.env.BELAY_TEST_MODE === '1' && Number.isInteger(n) && n >= 0 ? n : STALL_WAKE_MS; // the knob is test-only
};

const usable = (snap) => !!snap && !snap.failed && !snap.readFailed && Array.isArray(snap.tasks);
const isNotNow = (s) => !!s && s.outcome === 'skipped' && /^E_NOT_NOW/.test(String(s.error || ''));
// The latest log row of a step on a task says whether it is waiting on E_NOT_NOW.
const latestOf = (steps, c) => (steps || []).filter((s) => s.step === c.step && s.task_id === c.task_id).sort((a, b) => Number(b.seq) - Number(a.seq))[0] || {};
const waitingOn = (steps, c) => isNotNow(latestOf(steps, c));
// A step's wait on a busy worker (policy-steps-run.cjs busyOutcome) or on a tree (step-wait.cjs): the text of a skipped row, or of the wait a started claim was reopened from.
const WAITS = /^E_NOT_NOW: (?:waiting for |the tree of \S+ is held \((?:tree_occupied|tree_leased))/;
const TREE = /^E_NOT_NOW: the tree of (\S+) is held \((tree_occupied|tree_leased): (?:worker (\S+?)|a worker)[;)].*?task (\S+) is written/;
const waitText = (s) => (s.outcome === 'skipped' ? s.error : s.outcome === 'started' ? s.retake_of : null) || '';
const retaking = (s) => s.outcome === 'started' && WAITS.test(s.retake_of || '');
// A tree wait read from a row: { step, task, tree, flag, holder, written } or null.
const treeOf = (s) => { const m = TREE.exec(waitText(s)); return m ? { step: s.step, task: s.task_id, tree: m[1], flag: m[2], holder: m[3] || null, written: m[4] } : null; };
// A busy-worker wait (policy-steps-run.cjs WAIT_ROW) read from a row, paused ones left out (the pause is the wait's own voice): { step, task, holder, busy } or null.
const BUSY = /^E_NOT_NOW: waiting for \S+ (\S+), busy with task (\S+?),/;
const busyOf = (s) => { const m = BUSY.exec(waitText(s)); return m ? { step: s.step, task: s.task_id, holder: m[1], busy: m[2] } : null; };
const reviewRow = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// A review that stays `released` for good by design (refuted, or evaluated with no verdict) and whose work has since been answered: a fix of that work
// that is done, or a review of it that is done (holds), written after this one. That review owes the orchestrator nothing; the work's own rows say what is left of it.
function answeredReview(t, own) {
  if (!reviewRow(t)) return false;
  const byId = new Map(own.map((x) => [x.id, x]));
  const dep = Array.isArray(t.depends_on) ? t.depends_on : [];
  const works = dep.concat(dep.map((d) => byId.get(d)).filter((d) => d && d.repairs).map((d) => d.repairs)); // a re-review of a fix judges the root work the fix repairs
  const newer = (x) => Number(x.seq) > Number(t.seq); // a fix or review older than this refutation answers an earlier one
  return own.some((x) => x !== t && x.state === 'done' && newer(x) && ((x.repairs && works.includes(x.repairs)) || (reviewRow(x) && (Array.isArray(x.depends_on) ? x.depends_on : []).some((d) => works.includes(d)))));
}

// Whether an exception still unanswered is what holds a task: it is halted, depends (through any chain) on a halted task, or waits behind a red branch whose
// root is halted. That exception's wake has gone, so the stall wake does not repeat it. `c`: carriage(snap).
function blockedBy(c) {
  const out = new Set(c.halted);
  for (let grew = true; grew;) { grew = false; for (const t of c.tasks) if (!out.has(t.id) && (t.depends_on || []).some((d) => out.has(d))) { out.add(t.id); grew = true; } }
  const behindRed = !!(c.red && c.halted.has(c.red.root));
  return (t, merge = false) => out.has(t.id) || (merge && behindRed); // a red branch holds merges, not the open tasks beside it
}

// The done work whose plan merges it on hold and that is not merged, with nothing at work on it. `c`: carriage(snap). A plan merges only reviewed work (its
// integrate step waits on the review), so a work with no review plan and no review row is not one the plan will merge.
function unmergedOf(snap, c = carriage(snap, { executable: true })) {
  const plans = (t) => { const p = PW.policyOf(t, c.byId) || {}; return p.integrate === 'on_hold' && (!!p.review || !!(t.review && t.review.review_id)); };
  const blocked = blockedBy(c);
  return mine(c.tasks, c.runId).filter((t) => t.state === 'done' && !blocked(t, true) && !t.repairs && !reviewRow(t) && plans(t)
    && !PW.mergedOk(t) && !c.named.has(t.id) && !c.atWork.has(t.id)).map((t) => t.id).sort();
}

// The run's reading of "moving" (stall-moving.cjs: process and clock facts with a live owner and an age bound): -> null when it is moving, paused or unknown, else
// the rows the owed reading and the halted reading both start from. `seen` (the release-eval map) is not read: an evaluation moves only by its task row and the
// owner's recorded check; a `pending` entry says only that the watcher once saw one. `ctx`: { now, pidAlive, activity }.
function quietOf(snap, workers, seen, ctx = {}) {
  if (!usable(snap) || !Array.isArray(workers)) return null;
  if (snap.run && snap.run.paused_at != null) return null; // a paused run is a deliberate hold, not a stall
  const runId = snap.runId, steps = snap.steps || [], mc = SM.ctxOf(snap, ctx);
  if (workers.some((w) => w.run_id === runId && SM.workerMoves(w, mc))) return null;
  const own = mine(snap.tasks, runId);
  const mineSteps = steps.filter((s) => s.run_id === runId);
  const waits = mineSteps.filter((s) => retaking(s) || (isNotNow(s) && latestOf(steps, s) === s));
  const trees = waits.map(treeOf).filter(Boolean), busy = waits.map(busyOf).filter(Boolean);
  if (own.some((t) => t.state === 'released' && evalPending(t) && SM.evalMoves(t, mc))) return null;
  if (mineSteps.some((s) => s.outcome === 'started' && !retaking(s) && SM.stepMoves(s, mc))) return null;
  if ((snap.integrations || []).some((i) => i.state === 'merging' && !i.stale && (i.run_id === undefined || i.run_id === runId) && SM.mergeMoves(i, mc))) return null;
  const c = carriage(snap, { executable: true });
  const waiting = c.firstDue.filter((d) => waitingOn(steps, d));
  const due = c.firstDue.filter((d) => !waitingOn(steps, d)); // due and untaken: not movement, named
  for (const s of mineSteps) if (retaking(s) && !waiting.some((d) => d.step === s.step && d.task_id === s.task_id)) waiting.push({ step: s.step, task_id: s.task_id }); // a claim reopened from a wait: still the wait
  return { own, steps, c, waiting, trees, busy, due, workers };
}

// -> null when the run is moving, unknown or owes nothing; else { open, handed, unmerged, waiting, paused } (ids; waiting as `step task`), and, only when there are
// any, `due` (steps due the executor has not taken), `onPause` (tasks held by a paused worker) and `unknown` (not done, not moving, explained by none of the rest).
function stallOf(snap, workers, seen, ctx) {
  const q = quietOf(snap, workers, seen, ctx);
  if (!q) return null;
  const { own, steps, c, waiting, trees, busy } = q;
  const blocked = blockedBy(c);
  const free = (t) => !c.named.has(t.id) && !c.inStep(t) && !blocked(t);
  const open = own.filter((t) => t.state === 'open' && free(t)).map((t) => t.id).sort();
  const handed = own.filter((t) => t.state === 'released' && !evalPending(t) && free(t) && !answeredReview(t, own)).map((t) => t.id).sort();
  const unmerged = unmergedOf(snap, c);
  const pausedBy = (d) => { const m = /\(paused by (\S+?)\)/.exec(String(latestOf(steps, d).error || '')); return m ? m[1] : null; }; // the wait is on that pause, not on belay
  const treeOf1 = (d) => trees.find((w) => w.step === d.step && w.task === d.task_id);
  const why = (d) => { const w = treeOf1(d), b = busy.find((x) => x.step === d.step && x.task === d.task_id); return w ? ` (${w.flag}${w.holder ? ` by ${w.holder}` : ''}, tree of ${w.tree})` : b ? ` (${b.holder} busy with ${b.busy})` : ''; }; // what the wait is on, when the row says
  const held = waiting.filter((d) => !pausedBy(d)).map((d) => `${d.step} ${d.task_id}${why(d)}`);
  const paused = waiting.filter(pausedBy).map((d) => `${d.step} ${d.task_id} (${pausedBy(d)} paused its worker)`);
  const left = SM.leftOf(q, snap, blocked);
  const more = { ...(left.due.length ? { due: left.due } : {}), ...(left.onPause.length ? { onPause: left.onPause } : {}), ...(left.unknown.length ? { unknown: left.unknown } : {}) };
  return open.length || handed.length || unmerged.length || held.length || paused.length || Object.keys(more).length ? { open, handed, unmerged, waiting: held, paused, ...more } : null;
}

// The halts that hold a quiet run and that nobody has answered: a task of the run halted by an exception still active (derive: not lifted by an amend, not answered
// by the orchestrator, not cancelled), while nothing moves. stallOf leaves halted work out (its wake has gone); this is the reading beside it, for the time wake only,
// since the exits that wake named are refused once the task is done and only a plan amend lifts the halt (policy-wakes.cjs AMEND_LIFTS). -> [{ task, kind, state, lift }].
const LIFTS = {
  done: "only an amend of its (root work's) plan lifts a done one",
  e8done: "a done one is lifted by an amend of its (root work's) plan, or a passing merge of it",
  open: 'cancelling it or a plan amend lifts it',
  escalation: 're-assigning, cancelling, amending or evaluating it, or a plan amend, lifts it',
  escalationOn: 're-assign, cancel, amend or evaluate it, or a plan amend, lifts it', // `it`: the escalating task, named beside the root
  open8: 'cancelling or re-assigning it, or a plan amend, lifts it',
  other: 'E3 is answered as its wake says',
};
function haltedOf(snap, workers, seen, ctx) {
  const q = quietOf(snap, workers, seen, ctx);
  if (!q) return [];
  const byId = new Map(q.c.tasks.map((t) => [t.id, t]));
  const out = [], seenTask = new Set();
  for (const e of PW.derive({ ...snap, failures: snap.failures || [] })) {
    const t = byId.get(e.task_id);
    if (!PW.HALTING.has(e.exception) || e.lifted || !t || t.run_id !== snap.runId || t.state === 'cancelled' || seenTask.has(`${t.id} ${e.exception}`)) continue;
    seenTask.add(`${t.id} ${e.exception}`);
    const origin = e.exception === 'escalation' && e.detail && e.detail.task && byId.get(e.detail.task) ? byId.get(e.detail.task) : t; // an escalation is answered on the task that escalated (a fix, a review), not on its root
    const done = origin.state === 'done', on = origin !== t ? origin.id : null;
    const lift = e.exception === 'E3' ? 'other' : e.exception === 'E8' ? (t.state === 'done' ? 'e8done' : 'open8') : !PW.AMEND_LIFTS.has(e.exception) ? 'other' : e.exception === 'escalation' ? (done ? 'done' : on ? 'escalationOn' : 'escalation') : t.state === 'done' ? 'done' : 'open';
    out.push({ task: t.id, kind: e.exception, state: origin.state, on, lift });
  }
  return out.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : a.kind < b.kind ? -1 : 1));
}
const liftWords = (halts) => [...new Set(halts.map((h) => h.lift))].map((k) => LIFTS[k]).join('; ');

const fingerprint = (snap) => {
  const runId = snap.runId;
  const steps = (snap.steps || []).filter((s) => s.run_id === runId).map((s) => `s${s.seq}:${s.outcome === 'started' || isNotNow(s) ? 'w' : s.outcome}`);
  const ints = (snap.integrations || []).filter((i) => i.run_id === undefined || i.run_id === runId).map((i) => `i${i.id}:${i.seq}:${i.state}`);
  return mine(snap.tasks, runId).map((t) => `${t.id}:${t.seq}`).concat(steps, ints).sort().join(',');
};
const maxSeq = (snap) => Math.max(0, ...mine(snap.tasks, snap.runId).map((t) => Number(t.seq) || 0), ...(snap.steps || []).map((s) => Number(s.seq) || 0), ...(snap.integrations || []).map((i) => Number(i.seq) || 0));

module.exports = { stallOf, haltedOf, liftWords, unmergedOf, fingerprint, maxSeq, thresholdMs, usable, STALL_WAKE_MS };
