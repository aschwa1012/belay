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
const BSR = require('./build-share-run.cjs'); // tasks whose build spawns carry one `share` label use one plan-spawned builder
const crypto = require('node:crypto');
const DUE = require('./policy-due.cjs'); // which steps are due on a snapshot (the pure half, moved out of this file)
const { due, buildsInFlight, planOf, parse, MAX_PARALLEL_BUILDS } = DUE;
const RET = require('./policy-return.cjs'); // the workers the end of an earlier life of the run took from their tasks
const MB = require('./policy-merge-batch.cjs'); // the integrates due in one pass, merged by one call

const errText = (e) => `${(e && e.code) || 'E_INTERNAL'}: ${String((e && e.message) || e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 800)}`;
const keyOf = BG.keyOf;
const RESTART_GRACE_MS = 150000; // a restart claim younger than this may still be coming up: no other worker is started for its step
const MERGING = new Set(['integrate', 'rerun_merge']); // the steps that merge into the run's branch: one at a time, beside the rest of the pass
const SENDS = new Set(['build', 'review', 'fix', 're_review', 'follow_up', 'relaunch', 'restart_silent', RET.STEP, ...RF.SENDING]); // the steps that send a worker work (the budget rule); integrate sends none
const mergedOk = PW.mergedOk; // landed, and its integration's checks did not fail (the build gate's test, shared with policy-wakes.cjs)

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
  let returning = Promise.resolve(); // the returns of this life's start, one after the other
  let side = null; // the pass a tick starts while a merge and its checks run

  const read = async (fn, field, fallback) => { const r = await fn({}); return (r && r[field]) || fallback; };
  const stepLog = require('./step-log.cjs').createStepLog((a) => g.policy.list(a)); // every row of the run's step log, paged, re-reading only rows that can still change (step-log.cjs)
  const readSteps = () => stepLog.read();
  const shareOf = new Map(); // worker id -> the share label of the review step that spawned it
  const buildShareOf = new Map(); // worker id -> the share label of the build step that spawned it
  const retire = createRetire({ spawnedFor, shareOf, buildShareOf, retired, read, g, stopWorker, log, errText, runId, recordOf });
  // What policy-rounds.cjs needs beside the rows: the run's fix caps, and the evaluations that ended with no result (read only when a hand-back waits on one).
  const extras = async (tasks, run) => ({ rounds: { caps: RF.capsOf(run) }, failures: tasks.some((t) => t.run_id === runId && t.state === 'released' && t.handoff) ? await RF.readFailures(g, runId, tasks, inHand) : [] });
  // Whether the run manager still has an evaluation for this worker running or about to start, after the worker itself ended, or is bringing the worker back (its next turn end evaluates): nothing is run a second time.
  // A worker that died under this run manager has its hand-back looked for by the manager itself for a few seconds (late-handback.cjs): the plan waits until that look has ended.
  const looking = (w) => !!w.settled && w.settledState === 'dead' && !(w.lateHandback && w.lateHandback.launches === w.launches && w.lateHandback.done);
  const inHand = (id) => { const w = recordOf ? recordOf(id) : null; return !!w && !!(looking(w) ||w.op || w.restartInFlight || (w.evaluation && !w.evaluation.done) || w.releaseIds || w.pendingTurnEnd || w.turnClosing); };

  // Once per adapter life, at its first pass: a claim still `started` whose claimant is no longer alive (pid and creation time) belongs to a life that
  // ended mid-step; a live claimant's claim, ours or another adapter's on the same run, is left alone. A claim with no claimant is a dead one's. Its effect may have landed: the row stamped with the claim's trigger (policy.list's `effect`) is
  // named, else the claim is an interrupted exception. It is never resumed or retried. An integrate step whose work the orchestrator has merged since is superseded by that merge (late-merge.cjs). A merge the live store owner still runs (`in_flight`) is left for a later pass.
  async function sweep(steps, tasks) {
    const out = [];
    let left = false;
    const merged = (s) => s.outcome === 'started' && s.step === 'integrate' && !!s.effect, byId = new Map(tasks.map((t) => [t.id, t]));
    const ints = steps.some((s) => s.outcome === 'started' && (s.step === 'integrate' || s.in_flight)) ? await staleMarked(await read(g.integration.list, 'integrations', [])) : [];
    const runs = (s) => !!s.in_flight && !ints.some((i) => i.stale === true && `integration:${i.id}` === s.partial); // `in_flight` goes by the pid alone, which this process may have been given after the one that merged had ended
    const redOf = (s) => (merged(s) ? RF.redLeft(ints.find((i) => `integration:${i.id}` === s.effect), byId.get(s.task_id), byId, (t) => planOf(t, byId)) : null);
    const seen = new Map();
    const live = async (pid, created) => { const k = `${pid}|${created}`; if (!seen.has(k)) { const me = await ownId(); seen.set(k, pid === me.pid && String(created) === String(me.created) ? true : await alive(pid, created)); } return seen.get(k); };
    for (const s of steps) {
      if (s.run_id !== runId || s.outcome !== 'started') continue;
      if (s.claimant_pid && await live(s.claimant_pid, s.claimant_created)) continue;
      if (runs(s)) { left = true; continue; }
      try {
        // A return the end of the run cut off is no failure of the task: the next life has a return of its own, which a halt would hold back.
        if (s.step === RET.STEP) { await g.policy.finish({ seq: s.seq, outcome: 'skipped', error: 'the run ended before the worker was back' }); out.push(s.seq); continue; }
        const red = redOf(s), late = !red && (s.effect || (s.ended && s.ended.outcome !== 'exception')) ? null : require('./late-merge.cjs').of(s, tasks, byId, ints);
        if (late && late.running) { left = true; continue; } // the orchestrator is merging the work now: its result says how the step ends
        await g.policy.finish(late
          ? { seq: s.seq, outcome: 'superseded', row_ref: `integration:${late.by.id}` }
          : red
          ? { seq: s.seq, outcome: 'exception', row_ref: s.effect, error: red }
          : s.effect
          ? { seq: s.seq, outcome: 'done', row_ref: s.effect }
          : s.ended // the merge has a result, and this work's step ends on it as it would have in the live run
          ? { seq: s.seq, ...s.ended }
          : /^integration:/.test(s.partial || '') // the way out stands last: a wake cut to its size keeps the end
          ? { seq: s.seq, outcome: 'exception', row_ref: s.partial, error: `interrupted: ${s.partial}, the merge of step ${s.step}, ended with the process that ran it, before its result was recorded; belay does not resume a step: call integrate again` }
          : s.partial
          ? { seq: s.seq, outcome: 'exception', row_ref: s.partial, error: `interrupted: the adapter that claimed step ${s.step} on ${s.trigger_table}:${s.trigger_id}:${s.trigger_seq} ended after writing ${s.partial} and before the step's last write (its assignment); belay does not resume a step, so check and act` }
          : { seq: s.seq, outcome: 'exception', error: `interrupted: the adapter that claimed step ${s.step} on ${s.trigger_table}:${s.trigger_id}:${s.trigger_seq} ended before it finished it and wrote nothing that carries its stamp; belay does not resume a step${MERGING.has(s.step) ? ': call integrate again' : ', so check and act'}` });
        out.push(s.seq);
      } catch (e) { log(`policy sweep ${s.seq}: ${errText(e)}`); }
    }
    swept = !left;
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
  // Every read the recheck needs, on fresh rows; `seqs`: the claims of the step (or of a batch of merges) that are not counted as taken. -> { run, early } when the run
  // has ended or is paused, else { run, tasks, list (the candidates due now), halts }.
  async function freshFor(c, seqs) {
    const got = await rd(() => g.run.get({}), 'run.get'), run = got.run, life = RET.lifeOf(got);
    if (!run || run.ended_at != null) return { run, early: 'the run has ended after the step was claimed' };
    if (run.paused_at != null) return { run, early: 'E_PAUSED: the run was paused after the step was claimed; the claim is reopened and the step retaken after the resume' };
    const tasks = await rd(() => read(g.task.list, 'tasks', []), 'task.list');
    const integrations = c.step === 'integrate' || c.step === 'build' || c.trigger.table === 'integration' ? await rd(async () => staleMarked(await read(g.integration.list, 'integrations', [])), 'integration.list') : [];
    const rl = c.step === 'relaunch' || c.step === 'restart_silent' || c.step === RET.STEP ? { life, steps: (await rd(() => readSteps(), 'policy.list')).filter((r) => !(r.step === c.step && r.outcome === 'started' && r.trigger_table === c.trigger.table && r.trigger_id === c.trigger.id && Number(r.trigger_seq) === c.trigger.seq)), workers: await rd(() => read(g.worker.list, 'workers', []), 'worker.list') } : {}; // this claim is not a used relaunch
    const stepLogNow = await rd(() => readSteps(), 'policy.list');
    const roundSteps = stepLogNow.filter((r) => !seqs.includes(r.seq)); // the rounds read the step log, without this step's own claim
    const ex = await rd(() => extras(tasks, run), 'run.get or failures');
    // The halts are judged on the very rows the due check uses (one task.list, one instant), plus the integrations and revisions they also derive from; a halted task holds no build slot.
    // Only the integration read is a store read that marks the claim for a retake; plan revisions fail soft (readRevisions answers undefined), and a throw from a derivation is a bug.
    const forHalts = c.step === 'integrate' || c.step === 'build' || c.trigger.table === 'integration' ? integrations : await rd(async () => staleMarked(await read(g.integration.list, 'integrations', [])), 'integration.list');
    const halts = haltsOf(await factsNow(run, { steps: stepLogNow, tasks, ex, integrations: forHalts }));
    const list = due({ runId, tasks, integrations, roundSteps, ...rl, ...ex, halted: halts, maxBuilds: maxBuildsOf(run), steps: stepLogNow.filter((r) => !seqs.includes(r.seq)), ...(dataDir ? { isKilled: (w) => KM.isKilled(dataDir, w.id, w.pid, w.pid_created) } : {}) });
    return { run, tasks, list, halts };
  }
  // Whether the claimed step `c` is still due on `f` (freshFor's rows). `named`: the worker the pass's rows gave the step (a spawn's generated id is not one). -> a reason to skip, or null.
  function judge(c, f, named) {
    if (f.early) return f.early;
    const { run, halts } = f;
    const same = f.list.find((d) => keyOf(d.step, d.trigger) === keyOf(c.step, c.trigger));
    if (same && halts.has(c.task_id)) return `E_NOT_NOW: ${c.task_id} was halted after the step was claimed; the claim is reopened and the step retaken if the halt is lifted`;
    if (same && same.capped) return `E_NOT_NOW: no build slot is free after the claim (max_parallel_builds ${maxBuildsOf(run)}); the claim is reopened and the step retaken when one is`;
    if (!same) return `E_NOT_NOW: the plan or the facts changed after the claim: ${c.step} on ${c.trigger.table}:${c.trigger.id} is no longer due; the claim is reopened and the step retaken if it is due again`;
    if (c.step === 'review' && c.review && c.review.spawn && c.review.share && same.review && !same.review.spawn) return `E_NOT_NOW: the label ${c.review.share} has a reviewer since the claim; the claim is reopened and the step retaken to hand the review to it`;
    const sp = BSR.staleSpawn(c, same); if (sp) return sp;
    if (named && same.worker && same.worker !== named) return `E_NOT_NOW: the worker for ${c.step} on ${c.trigger.table}:${c.trigger.id} changed from ${named} to ${same.worker} after the claim; the claim is reopened and the step retaken with the new one`;
    if ((same.policy_rev ?? null) !== (c.policy_rev ?? null)) return `E_NOT_NOW: the plan moved from rev ${c.policy_rev} to rev ${same.policy_rev} after the claim; the claim is reopened and the step retaken`;
    return null;
  }
  async function stillDue(c, seq, seen, named = c.worker) {
    const f = await freshFor(c, [seq]);
    seen.run = f.run; if (f.tasks) seen.tasks = f.tasks;
    return judge(c, f, named);
  }
  // A recheck's read that failed (a marked store read): the claim is reopened with this text, or after READ_FAIL_MAX in a row it is one exception that names the read.
  function readFailed(rk, e) {
    const n = (readFails.get(rk) || 0) + 1; readFails.set(rk, n);
    if (n >= READ_FAIL_MAX) { readFails.delete(rk); throw Object.assign(new Error(`the ${e.stillDueRead} read failed ${n} times in a row after the claim: ${errText(e)}`), { code: 'E_READ_FAILED' }); }
    return `E_NOT_NOW: the facts could not be read after the claim (${errText(e)}); the claim is reopened and the step retaken`;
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
    if (!peer && (!c.worker || spawns || !SENDS.has(c.step) || c.step === 'relaunch' || c.step === RET.STEP)) return null;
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
        return readFailed(rk, e);
      });
      const over = why ? null : await budgetRefusal(c, seen);
      res = why ? { outcome: 'skipped', error: why } : over ? { outcome: c.step === 'relaunch' || c.step === 'restart_silent' ? 'skipped' : 'exception', error: over } : await STEPS.run(c, { core: stepCore, runId, recheckTasks: seen.tasks, assign: assignFor(stepCore), spawn: spawnFor ? spawnFor(stepCore) : null, restart: restartWorker, restartOnce: (step) => restartOnce(step, row.seq), restartTried, retaken: row.retake_of != null, startsRefused, stop: stopWorker, recordOf, dataDir });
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
    // So does the return of a worker, one at a time: a slow start holds back the next return and nothing else.
    const back = c.step === RET.STEP;
    if (!back && !RF.RERUN_STEPS.has(c.step)) return finishStep();
    const p = (back ? (returning = returning.then(finishStep, finishStep)) : finishStep()).catch((e) => log(`policy ${c.step} ${row.seq}: ${errText(e)}`)).then(() => { pending.delete(p); return stopped() ? null : tick().catch(() => {}); }); // the next step is taken at once, and settle() waits for it
    pending.add(p);
    return { outcome: 'started', detached: true };
  }

  // The integrates due in one pass: each gets its own claim, and the works still due after one fresh read are merged by ONE call checked once (policy-merge-batch.cjs). A work
  // that is no longer due waits for the next call, as does one past the core's limit of tasks per call. A batch of one is take(): exactly the single step.
  // -> [[candidate, outcome]] for the members whose claims this pass took.
  async function takeBatch(cs, taken) {
    if (cs.length === 1) return [[cs[0], await take(cs[0], taken)]];
    const me = await ownId();
    const out = []; const mine = [];
    for (const c of cs) {
      try {
        const { row, existing } = await g.policy.claim({ claimant_pid: me.pid, ...(me.created != null ? { claimant_created: String(me.created) } : {}), step: c.step, trigger: c.trigger, task_id: c.task_id, ...(c.policy_rev != null ? { policy_rev: c.policy_rev } : {}) });
        if (!existing) mine.push({ c, row, core: gatedCore(g.policyAs(row.seq), gate, 'the policy executor') });
      } catch (e) { log(`policy ${c.step} ${c.task_id}: ${errText(e)}`); out.push([c, { outcome: 'exception', error: errText(e) }]); } // nothing was claimed: the next pass retakes it
    }
    const MAX_TASKS = require('../core/integration-policy.cjs').MAX_TASKS;
    const verdict = new Map(); // member -> the outcome it ends with, once decided
    let ids = new Set(); const kept = [];
    for (const k of mine) {
      const next = new Set([...ids, ...k.c.task_ids]);
      if (kept.length && next.size > MAX_TASKS) { verdict.set(k, { outcome: 'skipped', error: `E_NOT_NOW: the batch is full (${MAX_TASKS} tasks); the claim is reopened and the merge retaken next` }); continue; }
      ids = next; kept.push(k);
    }
    if (kept.length) {
      const lk = keyOf(kept[0].c.step, kept[0].c.trigger);
      let f = null;
      try { f = await freshFor(kept[0].c, kept.map((k) => k.row.seq)); readFails.delete(lk); } catch (e) {
        let r; try { r = e && e.stillDueRead ? { outcome: 'skipped', error: readFailed(lk, e) } : { outcome: 'exception', error: errText(e) }; } catch (e2) { r = { outcome: 'exception', error: errText(e2) }; }
        for (const k of kept) verdict.set(k, r);
      }
      const live = [];
      for (const k of kept) { if (verdict.has(k)) continue; const why = judge(k.c, f, k.c.worker); if (why) verdict.set(k, { outcome: 'skipped', error: why }); else live.push(k); }
      if (live.length) {
        let ran;
        try { ran = await MB.run(live.map((k) => k.c), (c) => ({ core: live.find((k) => k.c === c).core, runId })); } catch (e) { ran = live.map((k) => ({ c: k.c, res: { outcome: 'exception', error: errText(e) } })); }
        for (const r of ran) verdict.set(live.find((k) => k.c === r.c), r.res);
      }
    }
    for (const k of mine) {
      let res = verdict.get(k) || { outcome: 'exception', error: 'the step returned no outcome' };
      if (res.outcome === 'exception' && !res.row_ref && /^E_PAUSED/.test(res.error || '')) res = { outcome: 'skipped', error: res.error }; // the core refused it for the pause: nothing was written
      if (res.outcome === 'exception' && !res.row_ref && require('./shutdown-gate.cjs').REFUSED_TEXT.test(res.error || '')) res = require('./shutdown-gate.cjs').skipped(String(res.error).slice(0, 200));
      try { await g.policy.finish({ seq: k.row.seq, ...res }); } catch (e) {
        res = { outcome: 'exception', error: `the step could not be recorded as ${res.outcome}: ${errText(e)}` };
        try { await g.policy.finish({ seq: k.row.seq, ...res }); } catch (e2) { log(`policy finish ${k.row.seq}: ${errText(e2)}`); out.push([k.c, { outcome: 'started' }]); continue; }
      }
      taken.push({ seq: k.row.seq, step: k.c.step, task_id: k.c.task_id, outcome: res.outcome, row_ref: res.row_ref || null });
      out.push([k.c, res]);
    }
    return out;
  }

  // One reconciliation. -> { steps: [{ seq, step, task_id, outcome, row_ref }], swept: [seq], held: 'paused'|'ended'|null }.
  async function pass() {
    const out = { steps: [], swept: [], held: null };
    const steps = await readSteps();
    const tasks = await read(g.task.list, 'tasks', []);
    if (!swept) out.swept = await sweep(steps, tasks);
    if (!tasks.some((t) => t.run_id === runId && parse(t.policy))) return out;
    const got = await g.run.get({}), run = got.run, life = RET.lifeOf(got);
    if (!run || run.ended_at != null) { out.held = 'ended'; return out; }
    if (run.paused_at != null) { out.held = 'paused'; return out; }
    const integrations = await staleMarked(await read(g.integration.list, 'integrations', []));
    const revisions = await PW.readRevisions(g.policy, runId, tasks); // an amend lifts a halt, and the fixes' creation order (policy-wakes derive)
    const ex = await extras(tasks, run);
    const snap = await factsNow(run, { steps, tasks, integrations, revisions, ex }); // the pass's one snapshot
    const halted = haltsOf(snap);
    const allSteps = readSteps; // the busy gate looks its own wait row up in the whole log
    const claimed = BG.claimedMap(steps); // a step whose (step, trigger) already has a claim is not taken again (build-gate.cjs, the readers' filter too)
    const workers = (life || require('./policy-relaunch.cjs').mayNeed(tasks.filter((t) => t.run_id === runId), steps, runId, (t) => PW.rootOf(t, new Map(tasks.map((r) => [r.id, r])))) || require('./policy-silent.cjs').mayNeed(tasks, runId)) && g.worker && g.worker.list ? await read(g.worker.list, 'workers', []) : undefined; // worker rows only while a task a builder may have left open exists
    const dueNow = due({ runId, tasks, integrations, steps, workers, life, halted, ...ex, ...(dataDir ? { isKilled: (w) => KM.isKilled(dataDir, w.id, w.pid, w.pid_created) } : {}), maxBuilds: maxBuildsOf(run) });
    if (readFails.size) { const keys = new Set(dueNow.map((d) => keyOf(d.step, d.trigger))); for (const k of readFails.keys()) if (!keys.has(k)) readFails.delete(k); } // a claim no longer due has no count
    const beside = []; // the integrate step runs beside the rest of the pass: a build, review or fix for another task is not held behind a merge's checks
    let ownLane = false; // this pass set `merging`: its merges are the ones in flight
    let batched = false; // this pass's integrates are one link already
    const settled = (taskId, res) => { if (res && res.outcome === 'exception' && !/^E_BUDGET/.test(res.error || '')) for (const id of PW.haltScope(taskId, tasks)) halted.add(id); };
    try { for (const c of dueNow) {
      if (stopped()) break;
      if (c.step === 'integrate' && batched) continue; // taken with the first one's batch
      if (MERGING.has(c.step) && merging && !ownLane) continue; // another pass's merge is in flight: one merge at a time, and a later pass takes this one
      if (c.capped || (c.waits && c.waits.spawn)) continue; // a task behind a label's builder still being spawned waits with no step to take; // max_parallel_builds: the task waits for a slot, no exception (ADR 0074 amendment 4)
      if (halted.has(c.task_id) || claimed.has(keyOf(c.step, c.trigger))) continue;
      const now = (await g.run.get({})).run; // a pause that began during this pass stops the next claim
      if (!now || now.ended_at != null || now.paused_at != null) { out.held = now && now.ended_at == null ? 'paused' : 'ended'; break; }
      try { for (const id of haltsOf(snap, await readSteps())) halted.add(id); } catch (e) { log(`policy halt re-read: ${errText(e)}`); } // a read that fails leaves the halts the pass already has // the halts the step log shows now (a side pass's exception, a detached step's) on the snapshot's other rows
      if (halted.has(c.task_id)) continue;
      if (MERGING.has(c.step) && merging && !ownLane) continue; // checked again with no await before the set: a side pass and this one cannot both start a chain
      if (MERGING.has(c.step)) {
        merging = true; ownLane = true; // this pass's merges are chained, each after the one before it; the rest of the pass does not wait for them
        claimed.set(keyOf(c.step, c.trigger), true);
        const prev = beside.length ? beside[beside.length - 1] : Promise.resolve();
        // Every link ends fulfilled, so none is ever an unhandled rejection and a failed one does not skip the merges after it: a claim the store refused is
        // that step's exception (nothing was written, so the next pass retakes it), exactly as the failure of an awaited step halts its task.
        if (c.step === 'integrate') { // every integrate due now is one merge call, checked once on the merged head (policy-merge-batch.cjs)
          batched = true;
          const batch = dueNow.filter((d) => d.step === 'integrate' && (d === c || (!d.capped && !halted.has(d.task_id) && !claimed.has(keyOf(d.step, d.trigger)))));
          for (const d of batch) claimed.set(keyOf(d.step, d.trigger), true);
          beside.push(prev.then(async () => {
            const members = batch.filter((d) => !halted.has(d.task_id));
            if (stopped() || !members.length) return null;
            let res;
            try { res = await takeBatch(members, out.steps); } catch (e) { log(`policy integrate ${c.task_id}: ${errText(e)}`); res = members.map((d) => [d, { outcome: 'exception', error: errText(e) }]); }
            for (const [d, r] of res) settled(d.task_id, r);
            return res;
          }));
          continue;
        }
        beside.push(prev.then(async () => {
          if (stopped() || halted.has(c.task_id)) return null;
          let res;
          try { res = await take(c, out.steps); } catch (e) { log(`policy ${c.step} ${c.task_id}: ${errText(e)}`); res = { outcome: 'exception', error: errText(e) }; }
          settled(c.task_id, res); return res;
        }));
        continue;
      }
      const wait = await busyGate(c, allSteps, tasks);
      if (wait && wait.skip) continue; // already waiting for this worker, on this task: nothing to claim until it frees
      const cw = await require('./step-wait.cjs').carry(wait ? { ...c, waitSince: wait.since } : c, allSteps, tasks); // a step that waits on a temporary refusal names the task it wrote (step-wait.cjs)
      claimed.set(keyOf(c.step, c.trigger), true);
      settled(c.task_id, await take(cw, out.steps));
    } } finally { await Promise.allSettled(beside); if (ownLane) merging = false; } // the pass ends when its merges have, so a caller of tick() reads every step the pass took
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
