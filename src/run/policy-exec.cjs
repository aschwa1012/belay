'use strict';
// policy-exec.cjs — the policy executor (ADR 0072 decisions 1, 6 and 8). It runs in the orchestrator adapter, beside the run manager, and
// is level-triggered: each pass reads the store's facts (task rows, integration rows, the run's step log) and derives which steps are due
// now; a step is taken only after its claim row is written (policy.claim, unique per trigger), acts only through core calls made for that
// claim (core.policyAs(seq): the core stamps what it writes), and ends with the claim finished (policy.finish) naming the row it wrote or
// why it did not. Nothing is remembered but the claim rows, so a pause, a resume or an adapter restart needs no event replay:
//   - a paused or ended run takes no claim; the first pass after the resume finds the triggers that arrived meanwhile and takes them in
//     row order (the trigger's seq);
//   - a task halted by an exception (policy-wakes.cjs haltedIds) takes no step until a later row of the orchestrator lifts it;
//   - a claim found `started` at the start of a pass belongs to a life that ended mid-step. Its effect may or may not have landed, so it is
//     finished `exception` (E8) and never resumed or retried;
//   - a step that fails is finished `exception` and is not tried again: the claim's unique key keeps the trigger taken, and the task is
//     halted until the orchestrator acts. The orchestrator is woken by policy-wakes.cjs, never by this file.
// A step reads no message and no worker's words (invariant 8). `assignFor(stepCore)` is the adapter's own task_assign (compose.assign)
// made over the stamped core, so a policy assignment sends the worker the same text an orchestrator's does.

const PW = require('./policy-wakes.cjs');
const BG = require('./build-gate.cjs');
const PROC = require('./process.cjs');
const { gatedCore } = require('./gated-core.cjs');
const STEPS = require('./policy-steps-run.cjs');
const { workFinished, createRetire } = require('./policy-retire.cjs'); // the close of finished work's spawned workers
const BUD = require('./policy-budget.cjs');
const KM = require('../core/kill-mark.cjs');
const RF = require('./policy-rounds.cjs');
const { markStale } = require('./policy-stale.cjs');
const FUP = require('./policy-follow-up.cjs'); // when a follow-up is due, and who works and re-checks it
const BSR = require('./build-share-run.cjs'); // tasks whose build spawns carry one `share` label use one plan-spawned builder
const RS = require('../core/review-share.cjs'); // tasks whose review steps carry one `share` label use one plan-spawned reviewer
const PP = require('./review-panel.cjs'); // a work several reviewers judge at once: who a fix waits for, who re-reviews it, whose should-fix a follow-up carries
const RT = require('./review-trigger.cjs'); // the claim key of a step on one work through a review (one per covered work when the review judged several)
const MR = require('./made-review.cjs'); // a review the orchestrator made with a review step of its own: belay hands it out once what it covers is done
const crypto = require('node:crypto');

const parse = (v) => { if (v && typeof v === 'object') return v; try { const p = typeof v === 'string' ? JSON.parse(v) : null; return p && typeof p === 'object' ? p : null; } catch { return null; } };
const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 800)}`;
const keyOf = BG.keyOf;
const isRelease = BG.isRelease; // the plan's own evaluation of a hand-back (build-gate.cjs: one definition for the pass and the readers)
const RESTART_GRACE_MS = 150000; // a restart claim younger than this may still be coming up: no other worker is started for its step
const MAX_PARALLEL_BUILDS = 10; // the default cap on builds in flight when the run states none (ten since 2026-11-12, the operator's choice; it was four)
const MERGING = new Set(['integrate', 'rerun_merge']); // the steps that merge into the run's branch: one at a time, beside the rest of the pass
const SENDS = new Set(['build', 'review', 'fix', 're_review', 'follow_up', 'relaunch', 'restart_silent', ...RF.SENDING]); // the steps that send a worker work (the budget rule); integrate sends none
const leftOver0 = STEPS.leftOver; // a review a paused step made and did not hand over (never leased, never evaluated: policy-steps-run.cjs)
const isReviewTask = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// The plan a task acts under and its revision. The plan is policy-wakes.cjs policyOf (one definition of who inherits); the revision is that of
// the task holding it: the task's own, else the root work's.
function planOf(task, byId) {
  const plan = PW.policyOf(task, byId);
  if (!plan) return null;
  const holder = parse(task.policy) ? task : PW.rootOf(task, byId);
  return { plan, rev: Number.isInteger(holder.policy_rev) ? holder.policy_rev : null };
}
const handBy = (t) => (t && t.handoff && typeof t.handoff.by === 'string' ? t.handoff.by : null);
const merged = (t) => !!(t.integration && t.integration.state === 'merged');
const mergedOk = PW.mergedOk; // landed, and its integration's checks did not fail (the build gate's test, shared with policy-wakes.cjs)

// The builds in flight, as task ids: a leased work task, or a build or relaunch a pass has claimed (`started`) whose tree or spawn is still under way and holds no lease
// yet. Counting the second kind keeps two passes (the main one and the one beside a merge) from each filling the same slot. Each task counts once. The one definition
// of a slot: due() spends it, and gate-facts.cjs (task_list, the status line) reads the same number.
function buildsInFlight({ runId, tasks, steps }) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  const leasedNow = require('./lease-reads.cjs').holdsLease;
  const busy = require('./builder-wait.cjs').busyMap(tasks);
  const out = new Set((tasks || []).filter((t) => t.run_id === runId && t.state !== 'cancelled' && !isReviewTask(t) && leasedNow(t) && t.state !== 'done').map((t) => t.id));
  for (const s of steps || []) {
    if (s.run_id !== runId || (s.step !== 'build' && s.step !== 'relaunch') || s.outcome !== 'started') continue;
    const t = byId.get(s.task_id);
    if (t && !isReviewTask(t) && t.state !== 'done' && t.state !== 'cancelled' && !leasedNow(t) && !(s.worker_id && busy.has(s.worker_id) && busy.get(s.worker_id) !== t.id)) out.add(t.id); // a task handed to a builder that holds another is a wait on it (builder-wait.cjs): no slot
  }
  return out;
}

// -> the steps due on these rows, in row order (the trigger's seq, then the step's name). `snap`: { runId, tasks (task.list rows),
// integrations, steps, maxBuilds, rounds ({ caps }: the failures policy-rounds.cjs carries as rounds are read only when it is given), failures }. Pure: no store, no clock. A candidate: { step, task_id, trigger, policy_rev, worker (the named builder or refuter), ... }.
function due(snap) {
  // A review a done review or re_review step handed to a reviewer was leased once: if that reviewer died, the relaunch owns it, not the review step's retake.
  const handed = new Set((snap.steps || []).filter((s) => (s.step === 'review' || s.step === 're_review') && s.outcome === 'done' && s.row_ref).map((s) => String(s.row_ref).replace(/^task:/, '')));
  const leftOver = (r) => leftOver0(r) && !handed.has(r.id);
  const { runId } = snap;
  const all = snap.tasks || [];
  const byId = new Map(all.map((t) => [t.id, t]));
  const tasks = all.filter((t) => t.run_id === runId && t.state !== 'cancelled');
  // The build gate, read once. A dependency is ready when it is done and, if its plan merges it, merged: a dependent task's tree is then cut
  // from the run's branch with the dependency in it. A task a build step already took is not built again (its builder died or let go: the
  // orchestrator is woken for the death and decides). `snap.maxBuilds` caps the builds in flight: leased work tasks of the run; past it a
  // build is still listed, `capped: true`, so a reader sees the task is carried by the plan and the executor takes it once a slot frees.
  const built = new Map((snap.steps || []).filter((s) => s.run_id === runId && s.step === 'build' && (s.outcome === 'done' || s.outcome === 'started' || s.outcome === 'superseded')).map((s) => [s.task_id, s.outcome]));
  const ints = new Map((snap.integrations || []).map((i) => [i.id, i]));
  const taken = BG.claimedMap(snap.steps || []); // a build whose claim ended `exception` (or `skipped` and not reopened) is listed again but the pass never takes it: it spends no slot
  const gateCtx = { byId, built, ints, runId }; // build-gate.cjs: the gates, shared with the readers that say what holds a task
  const rf = snap.rounds ? RF.ctxOf({ runId, now: snap.now, tasks: all, steps: snap.roundSteps || snap.steps, failures: snap.failures, caps: snap.rounds.caps, integrations: snap.integrations }) : null; // failures the plan carries as rounds (policy-rounds.cjs)
  let slots = Number.isInteger(snap.maxBuilds) ? snap.maxBuilds - buildsInFlight({ runId, tasks: all, steps: snap.steps }).size : Infinity;
  const reviewsOf = new Map(); // task id -> the reviews (not cancelled) that depend on it
  for (const t of tasks) if (isReviewTask(t)) for (const d of Array.isArray(t.depends_on) ? t.depends_on : []) reviewsOf.set(d, (reviewsOf.get(d) || []).concat(t));
  // A task with no dependencies whose tree was cut from the run's own integration branch is a repair of a red head: it is merged onto it, where other work waits (policy-rounds.cjs redOf).
  // A repair of the head: its tree was cut from the integration branch by name (a sha is not recognised), and it either depends on nothing, or on merged work that includes the red work (the work
  // the newest red integration blames, `red.root`; every dependency must be merged). The plan's own build step cuts every dependent of merged work from that branch, so the tree alone says nothing:
  // an ordinary dependent that does not name the red work still waits for a green head. It is built and merged though the head is red.
  const red = rf ? RF.redOf(rf, (t) => planOf(t, byId)) : null; // a red branch takes no other merge until the failing work's fix lands (policy-rounds.cjs)
  gateCtx.repairsHead = BG.repairsHeadOf({ runId, byId, rf, red, RF }); // a repair of the red head is built and merged though the head is red (build-gate.cjs)
  // A merge in flight holds every other integrate back. A `merging` row whose owner is gone is no merge in flight (integration-state.cjs stale): the plan's integrate then
  // goes on, and the core closes that row `abandoned` before it merges (methods-integration.cjs abandonStale), or refuses naming it when it cannot prove the owner gone.
  const merging = (snap.integrations || []).find((i) => i.run_id === runId && i.state === 'merging' && i.stale !== true) || null; // `stale` is read from the row: integration.list sets it, and the pass adds a reused pid (policy-stale.cjs)
  const out = [];
  const spawning = new Map(); // share label -> the review candidate of this pass that spawns the label's reviewer (the lowest trigger seq)
  const BW = require('./builder-wait.cjs'), BS = require('../core/build-share.cjs');
  const busyW = BW.busyNow(all, snap.steps, runId); // worker id -> the task it holds or is being handed; a build for such a worker waits on it
  const bst = { spawning: new Map(), shares: null }; // the pass's build share labels (build-share-run.cjs place)
  let shares = null; // label -> { worker, outcome } of the review claims: read when a task with a label comes due
  let driven = null; // the review tasks a review step already took (made-review.cjs): read when a made review is looked at
  const tref = (t) => ({ table: 'task', id: t.id, seq: Number(t.seq) || 0 });

  for (const x of tasks) {
    if (isReviewTask(x)) { // a reviewer that released with no verdict is asked again (once)
      const made = MR.isMade(x); // its own plan says who judges it (made-review.cjs): handed out when what it covers is done, and its reviewer relaunched by that plan
      if (made) MR.candidate(x, planOf(x, byId).rev, { byId, runId, spawning, taken, halted: snap.halted, out, shares: () => shares || (shares = RS.fromSteps(snap.steps)), driven: () => driven || (driven = MR.drivenIds(snap.steps)) });
      const pr = rf && x.state === 'released' ? planOf(x, byId) : null;
      const a = pr ? RF.action(x, pr.plan, rf) : null;
      if (a && a.step) out.push({ step: a.step, task_id: x.id, trigger: tref(x), policy_rev: pr.rev, worker: a.worker, prompt: a.prompt, root_id: PW.rootOf(byId.get((Array.isArray(x.depends_on) ? x.depends_on : [])[0]) || x, byId).id, ...(pr.plan.review && PP.entryOf(pr.plan, snap.steps, all, a.worker) ? { review: PP.entryOf(pr.plan, snap.steps, all, a.worker) } : {}) });
      const wk = byId.get((Array.isArray(x.depends_on) ? x.depends_on : [])[0]); // a reviewer the plan gave this review died: relaunched once, like a builder (policy-relaunch.cjs)
      const wp = made ? planOf(x, byId) : wk && planOf(wk, byId);
      const rr = wp ? require('./policy-relaunch.cjs').due(x, wp.plan, wp.rev, snap, PW.rootOf(wk, byId).id) : null;
      if (rr) out.push(rr);
      const rs = wp ? require('./policy-silent.cjs').due(x, wp.plan, wp.rev, snap, PW.rootOf(wk, byId).id) : null; // a reviewer the plan gave this review went silent: restarted once (policy-silent.cjs)
      if (rs) out.push(rs);
      continue;
    }
    const p = planOf(x, byId);
    if (!p) continue;
    const { plan, rev } = p;
    const root = PW.rootOf(x, byId);
    // A hand-back that failed its own evaluation, or could not be evaluated, goes back to its builder as a round (fix_eval, fix_run), after the re-run that comes first (rerun_*); a pass on a retry is noted.
    if (rf) {
      const a = RF.action(x, plan, rf);
      if (a && a.step) out.push({ step: a.step, task_id: x.id, trigger: tref(x), policy_rev: rev, worker: a.worker, root_id: root.id, ...(plan.build ? { build: plan.build } : {}), ...(a.prompt ? { prompt: a.prompt } : {}) });
      else if (RF.flakyDue(x, rf)) out.push({ step: 'note_flaky', task_id: x.id, trigger: tref(x), policy_rev: rev });
      const ca = RF.commitAction(x, plan, rf); // a done hand-back with no commit past its base goes back to its builder as a fix task
      if (ca && ca.step) out.push({ step: 'fix_commit', task_id: x.id, trigger: tref(x), policy_rev: rev, worker: ca.worker, ...(plan.build ? { build: plan.build } : {}), conflict_task: x.id, spec: ca.spec });
    }
    // build: an open work task nobody holds, whose dependencies are all done, and the plan names who builds it (a worker, or a spawn).
    // A task the orchestrator assigned has a lease and is skipped; a fix is made and assigned by its own step. A follow-up the follow_up step
    // made is open in its own tree, and is built here like any other planned task.
    if (BG.buildBlock(x, plan, gateCtx) === null) {
      const spent = taken.has(keyOf('build', tref(x))) || !!(snap.halted && snap.halted.has(x.id)); // a claimed or halted candidate will not be taken this pass: it does not hold a slot
      const cand = { step: 'build', task_id: x.id, trigger: tref(x), policy_rev: rev, build: plan.build, worker: plan.build.worker || (plan.build.spawn && plan.build.spawn.worker_id) || null, from_run: (Array.isArray(x.depends_on) ? x.depends_on : []).some((d) => merged(byId.get(d) || {})), ...(plan.integrate ? { integrate: true } : {}) };
      const at = BSR.place(cand, plan, { spent, steps: snap.steps, st: bst, out }); // a build share label: one task spawns the builder, the others are handed to it (build-share-run.cjs)
      if (at === 'skip') out.push(BW.spawnWait(cand, BS.labelOf(plan), bst.waitOn));
      if (at === 'replaced') { const pv = bst.replaced; if (pv && !pv.waits) out.push(BW.spawnWait(pv, BS.labelOf(plan), x.id)); }
      const busyOn = at === 'push' && !spent && cand.worker ? busyW.get(cand.worker) : null;
      if (busyOn && busyOn !== x.id) out.push({ ...cand, waits: { worker: cand.worker, task: busyOn } }); // queued behind a busy builder: listed, never capped, no slot (builder-wait.cjs)
      else if (at === 'push') { const capped = slots <= 0 && !spent; if (!capped && !spent) slots -= 1; out.push(capped ? { ...cand, capped: true } : cand); }
    }
    // relaunch (E4): a builder the plan gave this task died and its row is dead; the plan restarts it once (policy-relaunch.cjs), under the build cap.
    const rl = require('./policy-relaunch.cjs').due(x, plan, rev, snap, root.id);
    if (rl) { const capped = slots <= 0; if (!capped) slots -= 1; out.push(capped ? { ...rl, capped: true } : rl); }
    const rsl = require('./policy-silent.cjs').due(x, plan, rev, snap, root.id); // a builder the plan gave this task went silent: restarted once (policy-silent.cjs)
    if (rsl) out.push(rsl);
    // review: the work is done on a release evaluation, nothing reviews it, and the plan names who does (a worker, or a spawn).
    if (!x.repairs && plan.review && x.state === 'done' && isRelease(x) && !(rf && RF.commitHeld(x, rf))) for (const it of PP.reviewItems(x, plan, PP.raisersFor(x, plan, byId), reviewsOf.get(x.id) || [], rev, snap.steps)) { // a follow-up in the work's tree is re-checked by each reviewer that raised the findings; the plan's reviewer takes it when that one is gone
      const mine = reviewsOf.get(x.id) || [];
      if (it.panel ? !PP.stepOwed(it) : mine.filter((r) => !leftOver(r)).length || (x.review && x.review.review_id && !leftOver(byId.get(x.review.review_id)))) continue; // a review a paused step made and did not hand over does not count: the retake hands it over
      const { rv, cfg, trigger } = it;
      const sh = typeof cfg.share === 'string' ? cfg.share : null;
      const lw = sh && !rv ? (shares || (shares = RS.fromSteps(snap.steps))).get(sh) : null; // the label's reviewer, once its first review step has one
      const shared = lw ? { worker: lw.worker, share: sh } : null;
      if (!lw || lw.outcome === 'done') { // a reviewer still being spawned for the label is waited for: the next pass hands this review to it
        const takeable = !(snap.halted && snap.halted.has(x.id)) && !taken.has(keyOf('review', trigger)); // only a task the pass can take may be elected to spawn: a failed or halted one must not strand the label
        if (takeable || !sh || rv || lw) RS.admit(spawning, sh && !rv && !lw ? sh : null, { step: 'review', task_id: x.id, trigger, policy_rev: rev, review: rv ? { worker: rv } : shared || cfg, ...(rv ? { fallback_review: cfg, ...(it.alternatives ? { alternatives: it.alternatives, exclude: it.exclude } : {}) } : {}), worker: rv || (shared && shared.worker) || cfg.worker || (cfg.spawn && cfg.spawn.worker_id) || null, ...(it.panel ? { panel: true, entry: it.k } : {}) }, out);
      }
    }
    // fix: the work's review is refuted (belay's own evaluation) and a round is left; the fix goes to the one who built what was judged.
    // A fix the orchestrator made with fix_from_review for this refutation (answers names it) that nobody holds is assigned by the same step, to the same builder, as a round the plan makes (the step finds it as the live fix).
    const handFix = !x.repairs && x.review && x.review.state === 'refuted' ? tasks.find((t) => t.repairs && t.run_id === runId && t.state === 'open' && !t.lease && Array.isArray(t.answers) && t.answers.includes(x.review.review_id) && PW.rootOf(t, byId).id === x.id) : null;
    const answeredFix = !handFix && !x.repairs && x.review && x.review.state === 'refuted' && tasks.some((t) => t.repairs && t.run_id === runId && t.state !== 'cancelled' && Array.isArray(t.answers) && t.answers.includes(x.review.review_id) && PW.rootOf(t, byId).id === x.id); // a fix of this review already stands (the orchestrator's fix_from_review, done included): the plan makes no second one
    if (!x.repairs && plan.fix === 'builder' && x.review && x.review.state === 'refuted' && !answeredFix && (handFix || PW.fixRoundsLeft(x.review, rf ? RF.stepRounds(rf, root.id) : 0))) {
      const R = byId.get(x.review.review_id);
      const peers = R && !handFix ? PP.pendingPeers(R, RT.judgedOf(R, x, byId, PW.rootOf), reviewsOf, tasks.filter((t) => t.repairs && PW.rootOf(t, byId).id === x.id)) : []; // another reviewer has not answered: the fix waits (a wait row, like a busy worker's), so it carries every refuter's findings and is made once
      if (R && R.run_id === runId && isRelease(R) && !(RT.many(R) && merged(x))) { // a review over several tasks judged again does not send merged work back for a fix: its verdict is in the review's detail.verdicts
        const judgedId = RT.judgedOf(R, x, byId, PW.rootOf); // the member of the review that judged this work: its builder takes the fix (a review over several tasks has one per work)
        const judged = byId.get(judgedId);
        out.push({ step: 'fix', task_id: x.id, trigger: RT.trigger(R, x), policy_rev: rev, worker: handBy(judged) || handBy(x), ...(plan.build ? { build: plan.build } : {}), review_id: R.id, ...(RT.many(R) ? { judged: judgedId } : {}), ...(peers.length ? { peers } : {}) });
      }
    }
    // re_review: a fix task is done on belay's own evaluation and nothing reviews it yet; the review goes to the one who refuted.
    if (x.repairs && x.state === 'done' && plan.re_review === 'refuter' && isRelease(x) && !(rf && RF.isMergeFix(rf, x))) { // a fix that resolved a merge is checked by the retried merge, not re-reviewed
      for (const c of PP.reReviews(x, root, byId, (reviewsOf.get(x.id) || []).filter((r) => !leftOver(r)), snap.steps)) out.push({ step: 're_review', task_id: root.id, trigger: c.trigger, policy_rev: rev, worker: c.worker, ...(plan.review && PP.entryOf(plan, snap.steps, all, c.worker) ? { review: PP.entryOf(plan, snap.steps, all, c.worker) } : {}), fix_id: x.id, review_id: c.review_id, ...(c.panel ? { panel: c.panel } : {}) }); // one per refuter the fix answers
    }
    // follow_up (B1, ADR 0064): the work's review holds with should-fix findings, no follow-up answers that review yet and the run's
    // max_follow_ups leaves one; the step makes the follow-up and gives it to the work's builder in the work's tree (policy-follow-up.cjs). Past the cap nothing is due: the work
    // integrates on its hold, and the findings are named in the done wake. The judged task stays done and integrable either way.
    const fu = FUP.due(x, plan, rev, { runId, byId, all });
    if (fu) out.push(fu);
    // integrate: the work's review holds, the work is done and not on the branch, and every task it depends on has landed.
    // After a merge-side fix (fix_conflict, fix_checks) is done, the merge is tried again with that fix in the unit; its trigger is the fix.
    const mf = rf ? RF.mergeFixOf(rf, x.id) : null;
    if (!x.repairs && plan.integrate === 'on_hold' && x.state === 'done' && BG.mergeBlock(x, { ...gateCtx, rf, mf, merging, red, RF }) === null) {
      const R = byId.get(x.review.review_id);
      const underFix = !!R && RT.many(R) && tasks.some((t) => t.repairs && t.run_id === runId && !['done', 'cancelled'].includes(t.state) && PW.rootOf(t, byId).id === x.id); // a review over several tasks judged again does not merge work whose fix is still open
      if (R && !underFix) { // mergeBlock holds the review row's conditions (a released review of this run)
        const unit = merged(x) // a retry for merged work takes the work, the merge-side fix and exactly the fixes the gate found held and not on the branch: never a fix no review holds
          ? [x].concat(mf && !merged(mf) ? [mf] : [], BG.unmergedFixesOf(x, gateCtx, mf))
          : [x].concat(tasks.filter((t) => t.id !== x.id && t.repairs && PW.rootOf(t, byId).id === x.id && t.state === 'done'));
        out.push({ step: 'integrate', task_id: x.id, trigger: mf && !merged(mf) ? tref(mf) : RT.trigger(R, x), policy_rev: rev, task_ids: unit.map((t) => t.id), review_id: R.id, ...(rf && plan.fix === 'builder' ? { fixable: true } : {}), ...(merged(x) ? { retry: true } : {}) });
      }
    }
  }
  // An integration that stopped on a conflict, or whose checks failed, goes to the builder as a fix task (fix_conflict, fix_checks).
  if (rf) for (const i of rf.integrations) {
    const m = RF.mergeAction(i, rf, (t) => planOf(t, byId));
    if (m && m.step) out.push({ step: m.step, task_id: m.root.id, trigger: { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, policy_rev: m.rev, worker: m.worker, ...((planOf(m.task, byId) || { plan: {} }).plan.build ? { build: planOf(m.task, byId).plan.build } : {}), conflict_task: m.task.id, spec: RF.mergeSpec(m, runId) });
  }
  // An integration whose checks did not finish inside the call's budget (and no check really failed) is checked again, only those checks, in a call of its own with the full budget (once per integration).
  if (rf) for (const i of rf.integrations) {
    const m = RF.rerunMergeAction(i, rf, (t) => planOf(t, byId));
    if (m && !m.wait) out.push({ step: 'rerun_merge', task_id: m.root.id, trigger: { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, policy_rev: m.rev, task_ids: m.task_ids });
  }
  return require('./review-wait.cjs').mark(out, busyW, byId).sort((a, b) => a.trigger.seq - b.trigger.seq || (a.step < b.step ? -1 : a.step > b.step ? 1 : 0)); // a review for a reviewer busy with another task waits on it (review-wait.cjs)
}

// `core`: the harness view of the adapter's core (policy.claim and policy.finish are the harness channel's). `assignFor(stepCore)`: the
// adapter's task_assign made over a core view. `closing()`: the run manager is closing. `closeWaitMs`: how long close() lets a step in
// flight finish before every further core call is refused.
// `spawnFor(stepCore)`: the run manager's spawn made over a step's view (policy-steps-run.cjs spawnFor); null when the run has none. `turnOf(id)`:
// the turn a message to that live worker starts (the claim records it, so the step log can join the turn's cost); null when unknown.
// `stopWorker(id)`: the run manager's graceful stop, for a worker a step spawned once its work needs it no more (null: never stopped).
function createPolicyExecutor({ core, runId, assignFor, spawnFor = null, restartWorker = null, dataDir = null, turnOf = null, closing = () => false, closeWaitMs = 2000, log = () => {}, identity = null, aliveBy = null, stopWorker = null, ownerInfo = null, recordOf = null, startsRefused = () => false }) {
  const spawnedFor = new Map(); // worker id -> the work task a build or review step spawned it for (this adapter's life)
  const retired = new Set();
  const gate = { aborted: false };
  const g = gatedCore(core, gate, 'the policy executor'); // a call begun after the owner's shutdown would elect a stray owner (invariant 2)
  let armed = false; let closed = false; let running = null; let again = false; let swept = false;
  // The adapter that claims: its pid and creation time (read once, on the first claim). A claim whose claimant is gone by that identity is a dead
  // life's; one whose claimant is alive, this process's own or another adapter's, is never swept.
  let own = identity ? Promise.resolve(identity) : null;
  const ownId = () => own || (own = PROC.createdOf(process.pid).then((r) => ({ pid: process.pid, created: r && r.created != null ? String(r.created) : null }), () => ({ pid: process.pid, created: null })));
  const maxBuildsOf = (run) => (Number.isInteger(run.max_parallel_builds) && run.max_parallel_builds > 0 ? run.max_parallel_builds : MAX_PARALLEL_BUILDS);
  const staleMarked = (list) => markStale(list, { ownerInfo, ownCreated: async () => (await ownId()).created }); // a reused pid on a merging row (policy-stale.cjs)
  const alive = aliveBy || (async (pid, created) => { if (created == null) return PROC.pidAlive(pid); const r = await PROC.createdOf(pid).catch(() => null); return !!r && String(r.created) === String(created); });
  const stopped = () => closed || gate.aborted || closing();
  const pending = new Set(); // steps running detached (a re-run of an evaluation, a pass beside a merge): claimed started, settled when they end
  let merging = false; // an integrate step of this adapter is in flight: merges into the run's branch are one at a time, and the rest of the plan goes on beside it
  let side = null; // the pass a tick starts while a merge and its checks run

  const read = async (fn, field, fallback) => { const r = await fn({}); return (r && r[field]) || fallback; };
  const stepLog = require('./step-log.cjs').createStepLog((a) => g.policy.list(a)); // every row of the run's step log, paged, re-reading only rows that can still change (step-log.cjs)
  const readSteps = () => stepLog.read();
  const shareOf = new Map(); // worker id -> the share label of the review step that spawned it
  const buildShareOf = new Map(); // worker id -> the share label of the build step that spawned it
  const retire = createRetire({ spawnedFor, shareOf, buildShareOf, retired, read, g, stopWorker, log, errText, runId, recordOf });
  // What policy-rounds.cjs needs beside the rows: the run's fix caps, and the evaluations that ended with no result (read only when a hand-back waits on one).
  const extras = async (tasks, run) => ({ rounds: { caps: RF.capsOf(run) }, failures: tasks.some((t) => t.run_id === runId && t.state === 'released' && t.handoff) ? await RF.readFailures(g, runId) : [] });

  // Once per adapter life, at its first pass: a claim still `started` whose claimant is no longer alive (pid and creation time) belongs to a life that
  // ended mid-step; a live claimant's claim, ours or another adapter's on the same run, is left alone. A claim with no claimant is a dead one's. Its effect may have landed: the row stamped with the claim's trigger (policy.list's `effect`) is
  // named, else the claim is an interrupted exception. It is never resumed or retried.
  async function sweep(steps) {
    const out = [];
    const seen = new Map();
    const live = async (pid, created) => { const k = `${pid}|${created}`; if (!seen.has(k)) { const me = await ownId(); seen.set(k, pid === me.pid && String(created) === String(me.created) ? true : await alive(pid, created)); } return seen.get(k); };
    for (const s of steps) {
      if (s.run_id !== runId || s.outcome !== 'started') continue;
      if (s.claimant_pid && await live(s.claimant_pid, s.claimant_created)) continue;
      try {
        await g.policy.finish(s.effect
          ? { seq: s.seq, outcome: 'done', row_ref: s.effect }
          : s.partial
          ? { seq: s.seq, outcome: 'exception', row_ref: s.partial, error: `interrupted: the adapter that claimed step ${s.step} on ${s.trigger_table}:${s.trigger_id}:${s.trigger_seq} ended after writing ${s.partial} and before the step's last write (its assignment); belay does not resume a step, so check and act` }
          : { seq: s.seq, outcome: 'exception', error: `interrupted: the adapter that claimed step ${s.step} on ${s.trigger_table}:${s.trigger_id}:${s.trigger_seq} ended before it finished it and wrote nothing that carries its stamp; belay does not resume a step, so check and act` });
        out.push(s.seq);
      } catch (e) { log(`policy sweep ${s.seq}: ${errText(e)}`); }
    }
    return out;
  }

  // One pass reads the task list once, and the halt check before each claim runs on that snapshot with a fresh read of the step log (the cheap read: from the
  // cursor, plus the few open rows). A task.list is the largest payload over the owner's pipe, and a step used to cost three. The snapshot goes stale as the pass
  // takes steps and as the orchestrator and workers write, so it decides nothing that is not rechecked on fresh rows after the claim (stillDue): the halt before
  // the claim only spares a claim that would be reopened as E_NOT_NOW. The build cap and the named worker's availability are rechecked there too (stillDue passes maxBuilds;
  // the step's first availability check reuses the recheck's rows). What still runs on the pass's own rows: which candidates exist (due above, level-triggered: a missed
  // one is taken next pass), and `settled`, which adds the halt scope of a step that failed this pass: the scope follows repairs links, which a task never gains after it
  // is created, and every candidate of this pass existed at its start, so a task made since cannot be one. retire reads fresh rows before it stops anyone.
  // What a halt is derived from, read together. `pre`: rows the caller already holds.
  async function factsNow(run, pre = {}) {
    const steps = pre.steps || await readSteps();
    const tasks = pre.tasks || await read(g.task.list, 'tasks', []);
    const integrations = pre.integrations || await staleMarked(await read(g.integration.list, 'integrations', []));
    const revisions = 'revisions' in pre ? pre.revisions : await PW.readRevisions(g.policy, runId, tasks); // an amend lifts a halt, and the fixes' creation order (policy-wakes derive)
    const ex = pre.ex || await extras(tasks, run);
    return { steps, tasks, integrations, revisions, ex };
  }
  // The halted task ids the snapshot's rows show; `steps` swaps in a newer step log.
  const haltsOf = (f, steps = f.steps) => PW.haltedIds(PW.derive({ runId, tasks: f.tasks, integrations: f.integrations, steps, revisions: f.revisions, ...f.ex }), f.tasks);

  // After the claim and just before the step's first write: the run is not paused or ended, and the step is still due on fresh rows at the plan
  // revision it was claimed at (the pass's snapshot can be minutes old after an integrate). -> a reason to skip, or null.
  // `seen` is the run row and the task rows this step's stillDue read, for the budget rule: one per step, since steps now run side by side.
  // A store read that threw is marked, so the pass retakes the step; any other throw in here is a bug and stays an exception.
  const rd = async (f, name) => { try { return await f(); } catch (e) { if (e && typeof e === 'object') e.stillDueRead = name; throw e; } };
  // A read that keeps failing reopens the same claim each pass: after this many in a row it is one exception (E8) that names the read.
  const readFails = new Map(); // keyOf(step, trigger) -> consecutive failures
  const READ_FAIL_MAX = 5;
  async function stillDue(c, seq, seen, named = c.worker) { // `named`: the worker the pass's rows gave the step (a spawn's generated id is not one)
    const run = (await rd(() => g.run.get({}), 'run.get')).run;
    seen.run = run;
    if (!run || run.ended_at != null) return 'the run has ended after the step was claimed';
    if (run.paused_at != null) return 'E_PAUSED: the run was paused after the step was claimed; the claim is reopened and the step retaken after the resume';
    const tasks = await rd(() => read(g.task.list, 'tasks', []), 'task.list');
    seen.tasks = tasks;
    const integrations = c.step === 'integrate' || c.step === 'build' || c.trigger.table === 'integration' ? await rd(async () => staleMarked(await read(g.integration.list, 'integrations', [])), 'integration.list') : [];
    const rl = c.step === 'relaunch' || c.step === 'restart_silent' ? { steps: (await rd(() => readSteps(), 'policy.list')).filter((r) => !(r.step === c.step && r.outcome === 'started' && r.trigger_table === c.trigger.table && r.trigger_id === c.trigger.id && Number(r.trigger_seq) === c.trigger.seq)), workers: await rd(() => read(g.worker.list, 'workers', []), 'worker.list') } : {}; // this claim is not a used relaunch
    const stepLogNow = await rd(() => readSteps(), 'policy.list');
    const roundSteps = stepLogNow.filter((r) => r.seq !== seq); // the rounds read the step log, without this step's own claim
    const ex = await rd(() => extras(tasks, run), 'run.get or failures');
    // The halts are judged on the very rows the due check uses (one task.list, one instant), plus the integrations and revisions they also derive from; a halted task holds no build slot.
    // Only the integration read is a store read that marks the claim for a retake; plan revisions fail soft (readRevisions answers undefined), and a throw from a derivation is a bug.
    const forHalts = c.step === 'integrate' || c.step === 'build' || c.trigger.table === 'integration' ? integrations : await rd(async () => staleMarked(await read(g.integration.list, 'integrations', [])), 'integration.list');
    const halts = haltsOf(await factsNow(run, { steps: stepLogNow, tasks, ex, integrations: forHalts }));
    const same = due({ runId, tasks, integrations, roundSteps, ...rl, ...ex, halted: halts, maxBuilds: maxBuildsOf(run), steps: stepLogNow.filter((r) => r.seq !== seq), ...(dataDir ? { isKilled: (w) => KM.isKilled(dataDir, w.id, w.pid, w.pid_created) } : {}) }).find((d) => keyOf(d.step, d.trigger) === keyOf(c.step, c.trigger));
    if (same && halts.has(c.task_id)) return `E_NOT_NOW: ${c.task_id} was halted after the step was claimed; the claim is reopened and the step retaken if the halt is lifted`;
    if (same && same.capped) return `E_NOT_NOW: no build slot is free after the claim (max_parallel_builds ${maxBuildsOf(run)}); the claim is reopened and the step retaken when one is`;
    if (!same) return `E_NOT_NOW: the plan or the facts changed after the claim: ${c.step} on ${c.trigger.table}:${c.trigger.id} is no longer due; the claim is reopened and the step retaken if it is due again`;
    if (c.step === 'review' && c.review && c.review.spawn && c.review.share && same.review && !same.review.spawn) return `E_NOT_NOW: the label ${c.review.share} has a reviewer since the claim; the claim is reopened and the step retaken to hand the review to it`;
    const sp = BSR.staleSpawn(c, same); if (sp) return sp;
    if (named && same.worker && same.worker !== named) return `E_NOT_NOW: the worker for ${c.step} on ${c.trigger.table}:${c.trigger.id} changed from ${named} to ${same.worker} after the claim; the claim is reopened and the step retaken with the new one`;
    if ((same.policy_rev ?? null) !== (c.policy_rev ?? null)) return `E_NOT_NOW: the plan moved from rev ${c.policy_rev} to rev ${same.policy_rev} after the claim; the claim is reopened and the step retaken`;
    return null;
  }

  // The budget rule (ADR 0075 decision 1): a step that sends work to a worker is not taken at the soft threshold. -> the refusal text or null.
  const budgetRefusal = (c, seen) => {
    if (!SENDS.has(c.step)) return null;
    const row = seen.tasks.find((t) => t.id === c.task_id); // the task row's own limit, read as the guard reads it (budget-guard.cjs loadAttach)
    return BUD.refusal(seen.run, { spend: (taskId) => g.usage.spend(taskId ? { task_id: taskId } : {}) }, c.task_id, row ? row.budget_usd : null);
  };

  // The restart of a dead worker for a step, once: a claim of its own (step `restart`, the dead worker and the step's trigger as its key), finished at once. -> true for
  // the first caller; false for every later one, across reopened claims and adapter lives; 'recent' for a later one while the first claim is younger than
  // RESTART_GRACE_MS (a slow restart may still be coming up: no other worker is started for the step yet).
  async function restartOnce(step, seq) {
    require('./shutdown-gate.cjs').refuse({ begun: startsRefused() }, 'restart', { worker_id: step.worker }); // a restart the manager would refuse spends nothing: no claim is written, so the next session restarts once
    const me = await ownId();
    const t = step.trigger;
    retired.delete(step.worker); // a builder brought back for a round is closed again once that work is merged, not left running to the run's end
    const { row, existing } = await g.policy.claim({ claimant_pid: me.pid, ...(me.created != null ? { claimant_created: String(me.created) } : {}), step: 'restart', trigger: { table: 'worker', id: require('./restart-key.cjs').restartTriggerId(step) }, task_id: step.task_id, worker_id: step.worker });
    if (existing) return Number.isFinite(row.at) && Date.now() - row.at < RESTART_GRACE_MS ? 'recent' : false;
    try { await g.policy.finish({ seq: row.seq, outcome: 'done', row_ref: `worker:${step.worker}` }); } catch (e) { log(`policy restart ${row.seq}: ${errText(e)}`); }
    return true;
  }

  // A step that names a live worker busy with another task waits (policy-steps-run.cjs busyOutcome): once the wait is recorded for the reason it stands on, the pass
  // does not claim the step again until the worker is free (the wait has no bound). -> null (take the step), or { skip: true }.
  // The step's own wait row is looked up in the whole step log, paged (policy.list alone returns the oldest 500 rows, and a long run's newer rows are past them).
  // The wait has no time bound (policy-steps-run.cjs): it ends when the worker frees, or in an exception when the worker has no row, was stopped by someone other than belay or cannot be restarted (policy-steps-run.cjs namedReady).
  async function busyGate(c, allRows, tasks) {
    const spawns = (c.step === 'build' && c.build && c.build.spawn) || (c.step === 'review' && c.review && c.review.spawn);
    const peer = c.step === 'fix' && c.peers && c.peers.length ? c.peers[0] : null; // a fix waits for a review that has not answered, as it would for a busy worker
    if (!peer && (!c.worker || spawns || !SENDS.has(c.step) || c.step === 'relaunch')) return null;
    const a = peer ? { busy: { task_id: peer.id } } : await STEPS.availability({ core: { worker: g.worker, task: { list: async () => ({ tasks }) } } }, c.worker, 'worker'); // the pass's own task rows: no extra read
    if (!a.busy) return null;
    const t = c.trigger;
    const prev = (await allRows()).find((s) => s.step === c.step && s.trigger_table === t.table && s.trigger_id === t.id && (Number(s.trigger_seq) || 0) === (Number(t.seq) || 0) && s.outcome === 'skipped' && STEPS.WAIT_RE.test(s.error || ''));
    const m = prev && (STEPS.parseWait(prev.error) || STEPS.parseUnheld(prev.error));
    const since = m ? m.since : Date.now();
    return { since, skip: !!m && m.busy === a.busy.task_id && (m.paused_by || null) === (a.busy.paused_by || null) && (!peer || (m.worker || null) === (peer.holder || null)) }; // the row is rewritten only when the worker's task or pause changes (a fix waiting for a review: when the review's holder does)
  }

  // Whether a restart was already started for this step's claim (the `restart` claim restartOnce makes), read-only: the retake of a reopened silent-worker claim asks it.
  async function restartTried(step) {
    const t = step.trigger;
    return (await readSteps()).some((r) => r.step === 'restart' && r.trigger_table === 'worker' && r.trigger_id === require('./restart-key.cjs').restartTriggerId(step));
  }

  async function take(c0, taken) {
    // The worker and the turn the step starts, known before the claim: a spawned reviewer's id is made here and its first turn is 1; a named
    // worker's next turn is the one its manager says. A turn the manager cannot say is left off (the log then prints no turn).
    const spawned = (c0.step === 'review' && c0.review && c0.review.spawn) || (c0.step === 'build' && c0.build && c0.build.spawn);
    // belay never substitutes an id the plan named: a retake after a pause spawns it in place (spawn-args.cjs checkIdFree allows this run's own dead row),
    // and an id a live worker holds is the spawn's refusal, an exception (E8).
    const c = spawned && !c0.worker ? { ...c0, worker: `${c0.step === 'build' ? 'bld' : 'rev'}-${crypto.randomUUID().slice(0, 8)}` } : c0;
    let turn = spawned ? 1 : null;
    if (turn == null && c.worker && turnOf) { try { const t = await turnOf(c.worker); if (Number.isInteger(t) && t > 0) turn = t; } catch { turn = null; } }
    const me = await ownId();
    const { row, existing } = await g.policy.claim({ claimant_pid: me.pid, ...(me.created != null ? { claimant_created: String(me.created) } : {}), step: c.step, trigger: c.trigger, task_id: c.task_id, ...(c.policy_rev != null ? { policy_rev: c.policy_rev } : {}), ...(c.worker ? { worker_id: c.worker } : {}), ...(turn != null ? { turn } : {}), ...(c.step === 'review' && c.review && c.review.share ? { share: c.review.share } : {}), ...(c.step === 'build' && c.build && c.build.share ? { share: c.build.share } : {}) });
    if (existing) return null;
    const stepCore = gatedCore(g.policyAs(row.seq), gate, 'the policy executor');
    async function finishStep() {
    let res;
    try {
      const rk = keyOf(c.step, c.trigger);
      const seen = { run: null, tasks: [] };
      const why = await stillDue(c, row.seq, seen, c0.worker).then((w) => { readFails.delete(rk); return w; }, (e) => {
        if (!(e && e.stillDueRead)) throw e;
        const n = (readFails.get(rk) || 0) + 1; readFails.set(rk, n);
        if (n >= READ_FAIL_MAX) { readFails.delete(rk); throw Object.assign(new Error(`the ${e.stillDueRead} read failed ${n} times in a row after the claim: ${errText(e)}`), { code: 'E_READ_FAILED' }); }
        return `E_NOT_NOW: the facts could not be read after the claim (${errText(e)}); the claim is reopened and the step retaken`;
      });
      const over = why ? null : await budgetRefusal(c, seen);
      res = why ? { outcome: 'skipped', error: why } : over ? { outcome: c.step === 'relaunch' || c.step === 'restart_silent' ? 'skipped' : 'exception', error: over } : await STEPS.run(c, { core: stepCore, runId, recheckTasks: seen.tasks, assign: assignFor(stepCore), spawn: spawnFor ? spawnFor(stepCore) : null, restart: restartWorker, restartOnce: (step) => restartOnce(step, row.seq), restartTried, startsRefused, stop: stopWorker, dataDir });
    } catch (e) { res = { outcome: 'exception', error: errText(e) }; }
    if (res && res.outcome === 'exception' && !res.row_ref && /^E_PAUSED/.test(res.error || '')) res = { outcome: 'skipped', error: res.error }; // the core refused it for the pause: nothing was written
    if (res && res.outcome === 'exception' && !res.row_ref && require('./shutdown-gate.cjs').REFUSED_TEXT.test(res.error || '')) res = require('./shutdown-gate.cjs').skipped(String(res.error).slice(0, 200)); // a start refused for the shutdown that no step caught: nothing was written, and the next session retakes it
    if (!res || !res.outcome) res = { outcome: 'exception', error: 'the step returned no outcome' };
    const spawnedId = res.spawned; delete res.spawned; // a coder a relaunch spawned: retired like the builder a build step spawns
    try { await g.policy.finish({ seq: row.seq, ...res }); } catch (e) {
      // A finish the store refused (a row_ref it could not find) is still a step that ended: it is recorded as the failure it is.
      res = { outcome: 'exception', error: `the step could not be recorded as ${res.outcome}: ${errText(e)}` };
      try { await g.policy.finish({ seq: row.seq, ...res }); } catch (e2) { log(`policy finish ${row.seq}: ${errText(e2)}`); return { seq: row.seq, step: c.step, outcome: 'started' }; }
    }
    taken.push({ seq: row.seq, step: c.step, task_id: c.task_id, outcome: res.outcome, row_ref: res.row_ref || null });
    if (res.outcome === 'done' && c.worker && (c.step === 'build' || c.step === 'review') && c[c.step] && c[c.step].spawn) { spawnedFor.set(c.worker, c.task_id); if (c.step === 'review' && c.review.share) shareOf.set(c.worker, c.review.share); if (c.step === 'build' && c.build.share) buildShareOf.set(c.worker, c.build.share); }
    if (res.outcome === 'done' && spawnedId) spawnedFor.set(spawnedId, c.root_id || c.task_id);
    return res;
    }
    // A re-run holds nothing else back: the claim stays started while the evaluation runs, and the pass goes on (the plan reads a started re-run as waiting).
    if (!RF.RERUN_STEPS.has(c.step)) return finishStep();
    const p = finishStep().catch((e) => log(`policy ${c.step} ${row.seq}: ${errText(e)}`)).then(() => { pending.delete(p); return stopped() ? null : tick().catch(() => {}); }); // the next step is taken at once, and settle() waits for it
    pending.add(p);
    return { outcome: 'started', detached: true };
  }

  // One reconciliation. -> { steps: [{ seq, step, task_id, outcome, row_ref }], swept: [seq], held: 'paused'|'ended'|null }.
  async function pass() {
    const out = { steps: [], swept: [], held: null };
    const steps = await readSteps();
    const tasks = await read(g.task.list, 'tasks', []);
    if (!swept) { out.swept = await sweep(steps); swept = true; }
    if (!tasks.some((t) => t.run_id === runId && parse(t.policy))) return out;
    const run = (await g.run.get({})).run;
    if (!run || run.ended_at != null) { out.held = 'ended'; return out; }
    if (run.paused_at != null) { out.held = 'paused'; return out; }
    const integrations = await staleMarked(await read(g.integration.list, 'integrations', []));
    const revisions = await PW.readRevisions(g.policy, runId, tasks); // an amend lifts a halt, and the fixes' creation order (policy-wakes derive)
    const ex = await extras(tasks, run);
    const snap = await factsNow(run, { steps, tasks, integrations, revisions, ex }); // the pass's one snapshot
    const halted = haltsOf(snap);
    const allSteps = readSteps; // the busy gate looks its own wait row up in the whole log
    const claimed = BG.claimedMap(steps); // a step whose (step, trigger) already has a claim is not taken again (build-gate.cjs, the readers' filter too)
    const workers = (require('./policy-relaunch.cjs').mayNeed(tasks.filter((t) => t.run_id === runId), steps, runId, (t) => PW.rootOf(t, new Map(tasks.map((r) => [r.id, r])))) || require('./policy-silent.cjs').mayNeed(tasks, runId)) && g.worker && g.worker.list ? await read(g.worker.list, 'workers', []) : undefined; // worker rows only while a task a builder may have left open exists
    const dueNow = due({ runId, tasks, integrations, steps, workers, halted, ...ex, ...(dataDir ? { isKilled: (w) => KM.isKilled(dataDir, w.id, w.pid, w.pid_created) } : {}), maxBuilds: maxBuildsOf(run) });
    if (readFails.size) { const keys = new Set(dueNow.map((d) => keyOf(d.step, d.trigger))); for (const k of readFails.keys()) if (!keys.has(k)) readFails.delete(k); } // a claim no longer due has no count
    const beside = []; // the integrate step runs beside the rest of the pass: a build, review or fix for another task is not held behind a merge's checks
    try { for (const c of dueNow) {
      if (stopped()) break;
      if (MERGING.has(c.step) && merging && !beside.length) continue; // another pass's merge is in flight: one merge at a time, and a later pass takes this one
      if (c.capped || (c.waits && c.waits.spawn)) continue; // a task behind a label's builder still being spawned waits with no step to take; // max_parallel_builds: the task waits for a slot, no exception (ADR 0074 amendment 4)
      if (halted.has(c.task_id) || claimed.has(keyOf(c.step, c.trigger))) continue;
      const now = (await g.run.get({})).run; // a pause that began during this pass stops the next claim
      if (!now || now.ended_at != null || now.paused_at != null) { out.held = now && now.ended_at == null ? 'paused' : 'ended'; break; }
      try { for (const id of haltsOf(snap, await readSteps())) halted.add(id); } catch (e) { log(`policy halt re-read: ${errText(e)}`); } // a read that fails leaves the halts the pass already has // the halts the step log shows now (a side pass's exception, a detached step's) on the snapshot's other rows
      if (halted.has(c.task_id)) continue;
      if (MERGING.has(c.step) && merging && !beside.length) continue; // checked again with no await before the set: a side pass and this one cannot both start a chain
      const settled = (res) => { if (res && res.outcome === 'exception' && !/^E_BUDGET/.test(res.error || '')) for (const id of PW.haltScope(c.task_id, tasks)) halted.add(id); };
      const wait = MERGING.has(c.step) ? null : await busyGate(c, allSteps, tasks); // integrate names no worker
      if (wait && wait.skip) continue; // already waiting for this worker, on this task: nothing to claim until it frees
      const cw = await require('./step-wait.cjs').carry(wait ? { ...c, waitSince: wait.since } : c, allSteps, tasks); // a step that waits on a temporary refusal names the task it wrote (step-wait.cjs)
      claimed.set(keyOf(c.step, c.trigger), true);
      if (MERGING.has(c.step)) {
        merging = true; // this pass's merges are chained, each after the one before it; the rest of the pass does not wait for them
        const prev = beside.length ? beside[beside.length - 1] : Promise.resolve();
        // Every link ends fulfilled, so none is ever an unhandled rejection and a failed one does not skip the merges after it: a claim the store refused is
        // that step's exception (nothing was written, so the next pass retakes it), exactly as the failure of an awaited step halts its task.
        beside.push(prev.then(async () => {
          if (stopped() || halted.has(c.task_id)) return null;
          let res;
          try { res = await take(c, out.steps); } catch (e) { log(`policy ${c.step} ${c.task_id}: ${errText(e)}`); res = { outcome: 'exception', error: errText(e) }; }
          settled(res); return res;
        }));
        continue;
      }
      settled(await take(cw, out.steps));
    } } finally { await Promise.allSettled(beside); if (beside.length) merging = false; } // the pass ends when its merges have, so a caller of tick() reads every step the pass took
    await Promise.all(beside);
    if (stopWorker && !stopped()) await retire(tasks, new Set(dueNow.map((d) => d.worker).filter(Boolean)), halted);
    return out;
  }

  // Run a pass, or ask the one in flight for another when it ends. Does nothing until armed (a run with no plan reads nothing).
  function tick() {
    if (!armed || closed) return Promise.resolve(null);
    if (running) {
      again = true; // the merge's end may make more due (a dependent, a retried merge): the pass in flight goes round once more
      if (merging && !side) { // a merge and its checks run for minutes: a pass beside it takes what is due now (never a second merge)
        side = pass().catch((e) => log(`policy pass: ${errText(e)}`)).then(() => { side = null; pending.delete(sideP); });
        const sideP = side; pending.add(sideP);
      }
      return running;
    }
    running = (async () => {
      try { let res; do { again = false; res = await pass(); } while (again && !stopped()); return res; } finally { running = null; }
    })();
    return running;
  }

  async function close() {
    closed = true; // no further claim
    if (running) {
      let timer; const cut = new Promise((r) => { timer = setTimeout(r, closeWaitMs); if (timer.unref) timer.unref(); });
      await Promise.race([running.catch(() => {}), cut]); clearTimeout(timer);
    }
    gate.aborted = true; // a step still in flight sends no further call; its claim stays `started` and the next life finishes it
  }

  return { settle: () => Promise.all([...pending]), tick, close, arm: () => { armed = true; }, isArmed: () => armed, pass, due };
}

module.exports = { workFinished, RESTART_GRACE_MS, createPolicyExecutor, due, buildsInFlight, planOf, keyOf, mergedOk, MAX_PARALLEL_BUILDS };
