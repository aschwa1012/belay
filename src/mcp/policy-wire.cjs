'use strict';
// policy-wire.cjs — starts the policy executor (src/run/policy-exec.cjs) in the orchestrator adapter, beside the run manager it acts
// through (ADR 0072 decision 1). It adds no process and no timer the manager does not already stop: a tick interval that is unref'd
// and cleared at the manager's shutdown, which closes the executor first. A run with no plan costs one task.list at start and nothing
// after (the executor is not armed): it is armed by the run's default plan, by a task_create that states a plan, or by a plan found
// at start.

const { createCompose } = require('./compose.cjs');
const { createPolicyExecutor } = require('../run/policy-exec.cjs');
const { spawnFor } = require('../run/policy-steps-run.cjs');

const TICK_MS = Number(process.env.BELAY_POLICY_TICK_MS) > 0 ? Number(process.env.BELAY_POLICY_TICK_MS) : 2000;
let current = null; let armEarly = false;

// task_create states a plan before the manager exists: remember it, and arm the executor when it starts.
function arm() { if (current) current.arm(); else armEarly = true; }

const viaPath = (core, dotted, args) => {
  const fn = dotted.split('.').reduce((o, k) => (o == null ? o : o[k]), core);
  if (typeof fn !== 'function') throw Object.assign(new Error(`the core exposes no method ${dotted}`), { code: 'E_INTERNAL' });
  return fn(args);
};

// Belay's close of finished work (retire) never stops a worker that holds a live lease: read inside the stop's own op, the last moment before the close. The
// orchestrator's and the operator's explicit stops do not come through here.
async function liveLease(h, id) {
  const live = (((await h.task.list({})) || {}).tasks || []).find((t) => require('../run/lease-reads.cjs').holdsLease(t) && t.lease.holder === id && t.state !== 'done' && t.state !== 'cancelled');
  if (live) throw Object.assign(new Error(`worker ${id} holds a live lease on task ${live.id}, so belay's close of finished work does not stop it; stop it by hand (worker_stop) when it should go`), { code: 'E_BUSY' });
}

// The refusal made inside the retire stop's own op: a live lease, or an assign in flight on the worker (compose marks the worker before the core commits the lease, so
// a lease that commits during the read above is seen here as a mark that is up or has moved: the idleReason pattern, run/idle-stop.cjs).
async function retireGuard(h, w, id, runId = null) {
  const busy = (why) => Object.assign(new Error(`worker ${id} ${why}, so belay's close of finished work does not stop it; stop it by hand (worker_stop) when it should go`), { code: 'E_BUSY' });
  if (w && (w.assigning || 0) > 0) throw busy('is being given a task');
  const seq = w ? w.assignSeq || 0 : 0;
  await liveLease(h, id);
  if (runId) { // a hand-back no evaluation has read yet is read when the worker's turn ends, and a stop now would make the run manager skip it. By the time this runs the stop's op has already cancelled a running evaluation (runOp), so this holds the open-turn phases only; the retire pass's own check is what holds a worker whose evaluation is running
    const RE = require('../run/release-eval.cjs');
    const held = (((await h.task.list({})) || {}).tasks || []).find((t) => RE.awaitsEvaluation(t, runId, id, Date.now(), w));
    if (held) throw busy(`has handed back task ${held.id} and its evaluation has not landed`);
  }
  if (w && ((w.assigning || 0) > 0 || (w.assignSeq || 0) !== seq)) throw busy('was given a task while its leases were read');
}

// `core`: the adapter's core (it has harness()); `manager`: the run manager just created; `run`: the attached run row or null.
function start({ core, manager, opts, run = null, log = () => {} }) {
  const h = typeof core.harness === 'function' ? core.harness() : null;
  if (!h || typeof h.policyAs !== 'function') return null; // a fixture core has no policy channel
  const assignFor = (stepCore) => createCompose({ callCore: (d, a) => viaPath(stepCore, d, a), manager: () => manager, openManager: async () => manager, dataDir: opts.dataDir, runId: opts.runId }).assign;
  const exec = createPolicyExecutor({ core: h, ownerInfo: typeof core.ownerInfo === 'function' ? () => core.ownerInfo() : null, runId: opts.runId, assignFor, spawnFor: spawnFor(manager), dataDir: opts.dataDir, restartWorker: typeof manager.restart === 'function' ? (id) => manager.restart({ worker_id: id, first_turn_timeout_ms: 60000, mcp_budget_ms: 30000 }) : null, stopWorker: typeof manager.stop === 'function' ? async (id, { retire = false } = {}) => { await require('../run/pause-owner.cjs').refuseStopOfOthersPause((x) => h.worker.get({ worker_id: x }), id, 'a plan step', typeof manager._worker === 'function' ? manager._worker(id) : null); return manager.stop({ worker_id: id, mode: 'graceful', by: 'retire', ...(retire ? { unless: () => retireGuard(h, typeof manager._worker === 'function' ? manager._worker(id) : null, id, opts.runId) } : {}) }); } : null, recordOf: (id) => (typeof manager._worker === 'function' ? manager._worker(id) : null), turnOf: (id) => { const w = typeof manager._worker === 'function' ? manager._worker(id) : null; return w && Number.isInteger(w.turns) ? w.turns + 1 : null; }, closing: () => manager._closing(), ...(typeof manager.startsRefused === 'function' ? { startsRefused: () => manager.startsRefused() } : {}), log });
  current = exec;
  const waitEnd = new AbortController(); // aborted at the manager's shutdown: a wait in flight takes no step and returns cancelled
  // One task.list at start (an indexed read of the run's task rows, once per adapter life) arms the executor when any task already carries a plan, so a restart mid-run loses nothing. A run with no plan pays only this read.
  // A worker_wait that arrives before it has finished waits for it (`settled`), so a first wait is never answered as if the run had no plan.
  let settled = Promise.resolve();
  if (armEarly || (run && run.policy_default)) exec.arm();
  else settled = h.task.list({}).then((r) => { if (((r && r.tasks) || []).some((t) => t.run_id === opts.runId && t.policy)) exec.arm(); }, () => {});
  // ADR 0074: a worker_wait that names no worker waits for the run once a plan is in force (the run manager asks `active()` at each call).
  if (typeof manager.setPolicyWait === 'function') {
    const rw = require('../run/run-wait.cjs').createRunWait({ core: h, runId: opts.runId, dataDir: opts.dataDir, armed: () => exec.isArmed(), settled, signal: waitEnd.signal });
    manager.setPolicyWait(rw);
  }
  const timer = setInterval(() => { exec.tick().catch((e) => log(`policy tick: ${e && e.code}: ${e && e.message}`)); }, TICK_MS);
  if (timer.unref) timer.unref();
  const shutdown = manager.shutdown;
  manager.shutdown = async (...a) => { waitEnd.abort(); clearInterval(timer); await exec.close(); current = null; return shutdown.apply(manager, a); };
  return exec;
}

module.exports = { start, arm, liveLease, retireGuard, TICK_MS };
