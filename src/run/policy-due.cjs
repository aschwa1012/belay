'use strict';
// policy-due.cjs - which policy steps are due on a snapshot of the store's rows (the pure half of the policy executor, policy-exec.cjs). Level-triggered: each call
// reads the rows it is given and derives the steps due now, in row order. No store, no clock; the executor claims and takes what this lists.

const PW = require('./policy-wakes.cjs');
const BG = require('./build-gate.cjs');
const STEPS = require('./policy-steps-run.cjs');
const RF = require('./policy-rounds.cjs');
const FUP = require('./policy-follow-up.cjs'); // when a follow-up is due, and who works and re-checks it
const BSR = require('./build-share-run.cjs'); // tasks whose build spawns carry one `share` label use one plan-spawned builder
const RD = require('../core/review-deps.cjs'); // what a dependency on a review stands for
const RS = require('../core/review-share.cjs'); // tasks whose review steps carry one `share` label use one plan-spawned reviewer
const PP = require('./review-panel.cjs'); // a work several reviewers judge at once: who a fix waits for, who re-reviews it, whose should-fix a follow-up carries
const RT = require('./review-trigger.cjs'); // the claim key of a step on one work through a review (one per covered work when the review judged several)
const MR = require('./made-review.cjs'); // a review the orchestrator made with a review step of its own: belay hands it out once what it covers is done

const parse = (v) => { if (v && typeof v === 'object') return v; try { const p = typeof v === 'string' ? JSON.parse(v) : null; return p && typeof p === 'object' ? p : null; } catch { return null; } };
const keyOf = BG.keyOf;
const isRelease = BG.isRelease; // the plan's own evaluation of a hand-back (build-gate.cjs: one definition for the pass and the readers)
const MAX_PARALLEL_BUILDS = 10; // the default cap on builds in flight when the run states none (ten since 2026-11-12, the operator's choice; it was four)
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

// The builds in flight, as task ids: a leased work task, or a build or relaunch a pass has claimed (`started`) whose tree or spawn is still under way and holds no lease
// yet. Counting the second kind keeps two passes (the main one and the one beside a merge) from each filling the same slot. Each task counts once. The one definition
// of a slot: due() spends it, and gate-facts.cjs (task_list, the status line) reads the same number.
function buildsInFlight({ runId, tasks, steps }) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  const leasedNow = require('./lease-reads.cjs').holdsLease;
  const busy = require('./builder-wait.cjs').busyMap(tasks);
  const out = new Set((tasks || []).filter((t) => t.run_id === runId && t.state !== 'cancelled' && !isReviewTask(t) && leasedNow(t) && t.state !== 'done').map((t) => t.id));
  for (const s of steps || []) {
    if (s.run_id !== runId || !['build', 'relaunch', 'return'].includes(s.step) || s.outcome !== 'started') continue;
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
  const inFlight = buildsInFlight({ runId, tasks: all, steps: snap.steps });
  let slots = Number.isInteger(snap.maxBuilds) ? snap.maxBuilds - inFlight.size : Infinity;
  // return: the workers the end of an earlier life took from their tasks (policy-return.cjs), before any new build takes a slot; one that still holds its task has its slot.
  const returns = require('./policy-return.cjs').list(snap).map((c) => {
    if (c.role === 'review' || inFlight.has(c.task_id) || taken.has(keyOf(c.step, c.trigger)) || (snap.halted && snap.halted.has(c.task_id))) return c;
    slots -= 1;
    return slots < 0 ? { ...c, capped: true } : c;
  });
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
  const out = [...returns];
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
      if (ca && ca.step) out.push({ step: 'fix_commit', task_id: root.id, trigger: tref(x), policy_rev: rev, worker: ca.worker, ...(plan.build ? { build: plan.build } : {}), conflict_task: x.id, spec: ca.spec });
    }
    // build: an open work task nobody holds, whose dependencies are all done, and the plan names who builds it (a worker, or a spawn).
    // A task the orchestrator assigned has a lease and is skipped; a fix is made and assigned by its own step. A follow-up the follow_up step
    // made is open in its own tree, and is built here like any other planned task.
    if (BG.buildBlock(x, plan, gateCtx) === null) {
      const spent = taken.has(keyOf('build', tref(x))) || !!(snap.halted && snap.halted.has(x.id)); // a claimed or halted candidate will not be taken this pass: it does not hold a slot
      const deps = RD.worksBehind(x.depends_on, (i) => byId.get(i)); // a review has no branch: the tree is cut from where the work it judged is
      const fromRun = deps.some((d) => merged(byId.get(d) || {}));
      const dw = deps.length === 1 ? (byId.get(deps[0]) || {}) : null; // one done dependency, when neither its plan nor the dependency's merges: its branch holds the work, so the tree is cut from it
      const depBranch = !fromRun && !plan.integrate && dw && dw.state === 'done' && !(planOf(dw, byId) || { plan: {} }).plan.integrate && dw.worktree && typeof dw.worktree.branch === 'string' ? dw.worktree.branch : null;
      const cand = { step: 'build', task_id: x.id, trigger: tref(x), policy_rev: rev, build: plan.build, worker: plan.build.worker || (plan.build.spawn && plan.build.spawn.worker_id) || null, from_run: fromRun, ...(depBranch ? { base_branch: depBranch } : {}), ...(plan.integrate ? { integrate: true } : {}) };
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
    if (x.repairs && x.state === 'done' && plan.re_review === 'refuter' && isRelease(x) && !(rf && (RF.isMergeFix(rf, x) || RF.commitHeld(x, rf, plan)))) { // a fix that resolved a merge is checked by the retried merge, not re-reviewed; one left uncommitted is committed first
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
    const took = m && m.step ? RF.mergeFixClaim(rf, m.step, i.id) : null; // the row's seq moves when its tree is removed (the end of a run): a step taken for the merge stays taken under the seq it was taken at
    if (m && m.step) out.push({ step: m.step, task_id: m.root.id, trigger: { table: 'integration', id: i.id, seq: Number(took ? took.trigger_seq : i.seq) || 0 }, policy_rev: m.rev, worker: m.worker, ...((planOf(m.task, byId) || { plan: {} }).plan.build ? { build: planOf(m.task, byId).plan.build } : {}), conflict_task: m.task.id, spec: RF.mergeSpec(m, runId) });
  }
  // An integration whose checks did not finish inside the call's budget (and no check really failed) is checked again, only those checks, in a call of its own with the full budget (once per integration).
  if (rf) for (const i of rf.integrations) {
    const m = RF.rerunMergeAction(i, rf, (t) => planOf(t, byId));
    if (m && !m.wait) out.push({ step: 'rerun_merge', task_id: m.root.id, trigger: { table: 'integration', id: i.id, seq: Number(i.seq) || 0 }, policy_rev: m.rev, task_ids: m.task_ids });
  }
  return require('./review-wait.cjs').mark(out, busyW, byId).sort((a, b) => a.trigger.seq - b.trigger.seq || (a.step < b.step ? -1 : a.step > b.step ? 1 : 0)); // a review for a reviewer busy with another task waits on it (review-wait.cjs)
}

module.exports = { due, buildsInFlight, planOf, parse, handBy, merged, isReviewTask, keyOf, MAX_PARALLEL_BUILDS };
