'use strict';
// pause-tools.cjs — the orchestrator's worker_pause and worker_resume: the manager's own pause and resume (the ones the CLI reaches over the
// adapter's pipe), answered compactly. The caller recorded on the pause is built here from this adapter's own identity, `<role>:<pid>`, as
// control.cjs builds it for the pipe: never from an argument (invariant 3; both tools are closed, so a `by` is refused by name).
// Pause is not built for Codex: both tools refuse a Codex worker and name what works.

const { S, str, DEBUG } = require('./tools-schema.cjs');
const { fail } = require('../run/errors.cjs');
const LG = require('../run/launch-gate.cjs');
const CB = require('./call-budget.cjs');

const TOOLS = [
  {
    name: 'worker_pause',
    description: 'Park a Claude Code worker: interrupt its turn, end its process, keep its session. Returns state, interrupt (sent, turn_cut), already; pending: true while it is still starting. Not Codex.',
    inputSchema: S({ worker_id: str(), view: DEBUG }, ['worker_id']),
  },
  {
    name: 'worker_resume',
    description: 'Relaunch a worker YOU paused, on its session. Returns branch, pids, session id, lease. message follows the resume line. Refused for an operator\'s pause and a paused run.',
    inputSchema: S({ worker_id: str(), message: str(), view: DEBUG }, ['worker_id']),
  },
];

const CODEX_WORDS = (tool, id) => `${tool}: worker ${id} is a Codex worker, and pause is not built for Codex (a Codex turn has no interrupt channel); worker_stop ends it, then worker_restart brings it back`;
const noop = () => {};
const dropped = (w) => ((w && w.queuedDropped) || []).reduce((n, d) => n + (d.count || 0), 0);

// WHO MAY LIFT A PAUSE: one place to change. The orchestrator resumes only a worker the orchestrator paused (a pause records `by` as
// `<role>:<pid>`, control.cjs). A worker the operator parked, or that a run pause (the operator's, a budget's, an embedder failure's)
// parked, is the operator's to resume; the operator's CLI may resume anything. A paused run is never lifted from here either way.
const { isOrchestratorsPause: mayResume } = require('../run/pause-owner.cjs'); // the ruling lives there, with the stop guard

function createPauseTools({ manager, caller, callCore = null, budgetMs = 100000, pendMs = 2000, env = process.env }) {
  // The tools' own bound stays under the client's tool timeout (MCP_TOOL_TIMEOUT), as the run manager's wait does (ADR 0029 decision 5).
  const bound = () => { const lim = CB.clientLimitMs(env); return lim > 0 ? Math.max(1000, Math.min(budgetMs, lim - CB.MARGIN_MS)) : budgetMs; };
  const by = () => `${caller.role}:${caller.pid}`; // the adapter's own identity, as the pipe builds it (control.cjs)

  async function codexRefusal(tool, r, id) {
    const w = r._worker(id);
    if (w && w.substrate === 'codex') fail('E_SUBSTRATE', CODEX_WORDS(tool, id), { worker_id: id, substrate: 'codex' });
  }
  // The manager adopts a worker it has not loaded while it answers, so the substrate is read again after a refusal: a Codex worker never
  // loaded here is refused as Codex, whatever the manager's own refusal said (resume says "not paused (state idle)").
  // Only the refusals a Codex worker's substrate explains are rewritten: any other error (another run's worker, a busy slot, a pause) stands.
  const rewrite = (tool, id, e, r) => {
    const w = r && r._worker(id);
    if (e && ((e.code === 'E_SUBSTRATE' && e.detail && e.detail.substrate === 'codex') || (w && w.substrate === 'codex' && (e.code === 'E_ARGS' || e.code === 'E_SUBSTRATE')))) throw Object.assign(new Error(CODEX_WORDS(tool, id)), { code: 'E_SUBSTRATE', detail: { worker_id: id, substrate: 'codex' } });
    throw e;
  };

  // What the worker's task is doing while it is parked: the lease is not renewed (its renewal runs in the worker's own process), and the plan does not
  // treat a park as a death (pause-plan-step.test.cjs).
  // What is known about the lease after a resume, and nothing more: held and live, held but expired (still the task's lease), released (a hand-back
  // may have landed), someone else's, none, or unreadable.
  function resumeNote(id, l, read) {
    if (!read) return 'the task\'s lease could not be read; task_list shows it';
    if (!l) return 'the task has no lease now; task_list shows its state';
    if (l.holder !== id) return `the task's lease is held by ${l.holder_role || 'another'} ${l.holder}, not this worker: a hand-back from it would be refused`;
    if (l.released_at) return 'the worker\'s lease on the task is released (a hand-back may already have landed); task_list shows the task\'s state';
    if (l.expires_at != null && Number(l.expires_at) < Date.now()) return `the worker's lease expired at ${l.expires_at}; it is still the task's lease and is renewed on the worker's next keepalive tick once the worker's stream is fresh, and a hand-back is accepted`;
    return 'the worker holds the task\'s lease (it renews it while it runs)';
  }

  async function taskNote(r, id, resumed = false, mine = true) {
    const w = r._worker(id);
    const tid = w && (w.taskId || (resumed && w.lostTasks && w.lostTasks[0] && w.lostTasks[0].task_id)); // a resume answer reports on the task the worker lost while parked (lost-tasks.cjs); a pause answer never does
    if (!tid) return undefined;
    let lease = null; let raw = null; let read = false;
    if (callCore) { try { raw = ((await callCore('task.get', { task_id: tid })) || {}).lease || null; read = true; if (raw && raw.holder === id) lease = { id: raw.id, expires_at: raw.expires_at }; } catch { /* the note stands without it */ } }
    if (resumed) return { id: tid, ...(lease ? { lease } : {}), note: resumeNote(id, raw, read) };
    if (!mine) return { id: tid, ...(lease ? { lease } : {}), note: `the lease is not renewed while parked and runs out at expires_at, and nothing wakes you when it does. This is not the orchestrator's pause: only the operator resumes or stops this worker (belay resume ${id})` };
    return { id: tid, ...(lease ? { lease } : {}), note: 'the lease is not renewed while parked and runs out at expires_at, and nothing wakes you when it does. worker_resume after that gives the worker the same lease back if nobody has been given the task since (its answer says so); task_assign gives the task to another worker (worker_stop releases no lease). A plan does not restart a paused worker (it is not dead) and reports an exception if a step needs it' };
  }

  const bounded = (p, ms, onLate) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { p.catch(noop); resolve(onLate()); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

  async function pause(args) {
    const id = args.worker_id;
    const r = await manager();
    await codexRefusal('worker_pause', r, id);
    const w = r._worker(id);
    const compacting = !!(w && w.cp && w.cp.inflight);
    const droppedBefore = dropped(w); // a harness /compact in flight when the pause arrived
    const call = r.pause({ worker_id: id, by: by() });
    let rec;
    try {
      // A launch in flight holds the pause until the worker is up (launch-gate.cjs): the answer is pending, not paused.
      if (w && LG.launchInFlight(w)) {
        rec = await bounded(call, pendMs, () => ({ pending: true }));
        if (rec.pending) {
          const now = r._worker(id);
          return { worker_id: id, paused: false, pending: true, state: (now && now.state) || null, note: 'a launch is in flight: the pause is held. It is not paused yet: the worker is parked once it is up, or the launch is refused E_PAUSED if it had not passed its last pre-launch check. Check status' };
        }
      } else rec = await bounded(call, bound(), () => ({ late: true }));
    } catch (e) { rewrite('worker_pause', id, e, r); }
    if (rec.late) return { worker_id: id, paused: false, in_flight: true, note: 'the park is still running and carries on; check status for state paused' };
    const row = rec.row || {};
    const out = {
      worker_id: id, paused: row.state === 'paused', already: !!rec.already, state: row.state || null,
      paused_at: rec.paused_at, paused_by: rec.paused_by, session_id: rec.session_id || row.session_id || null,
      ...(rec.already ? {} : {
        interrupt: { sent: !!(rec.interrupt && rec.interrupt.sent), response: (rec.interrupt && rec.interrupt.response_subtype) || null, turn_cut: !!rec.interrupted },
        exit: rec.exit ? { graceful: rec.exit.graceful, killed: rec.exit.killed, exit_code: rec.exit.exit_code } : null,
      }),
      ...(rec.parked_by_run_pause ? { parked_by_run_pause: rec.parked_by_run_pause } : {}),
    };
    if (compacting && !rec.already) {
      const lost = dropped(r._worker(id)) - droppedBefore; // this pause's own, not the worker's whole life
      out.compaction = { in_flight: true, note: 'a /compact was running; the process ended, so it did not finish, and it is not counted as a turn' + (lost > 0 ? `; ${lost} queued message(s) were dropped` : '') };
    }
    if (rec.already) out.note = `already paused by ${rec.paused_by}; nothing was done${mayResume(rec.paused_by) ? '' : `. Only the operator can resume it (belay resume ${id}); worker_resume refuses it`}`;
    const task = await taskNote(r, id, false, mayResume(rec.paused_by));
    if (task) out.task = task;
    return args.view === 'debug' ? { ...out, receipt: rec } : out;
  }

  // The pauses the orchestrator may not lift: the run's, whatever its cause, and a worker's own that the operator holds. A refusal names who
  // holds it and what the operator can do. The core decides the run pause (an interactive run's orchestrator is the user's own session).
  async function refuseUnlessMine(id, r) {
    if (callCore) { // the run row itself, not the gated assert: an interactive run is refused too
      let run = null;
      try { run = ((await callCore('run.get', {})) || {}).run || null; } catch { fail('E_PRECONDITION', 'worker_resume: could not read the run row, so whether the run is paused is not known; nothing was done', { worker_id: id }); }
      if (run && run.paused_at != null && run.ended_at == null) {
        fail('E_PAUSED', `worker_resume: the run is paused (${run.paused_by || 'no cause recorded'}), and the orchestrator does not lift a run pause or resume a worker under one, whatever paused the run (a budget, an embedder failure or the operator), in an interactive run too. The operator lifts it: belay resume ${run.id || '<run id>'}`, { worker_id: id, run_id: run.id || null, paused_by: run.paused_by || null, resumable_by: 'operator' });
      }
    }
    let by = null; let state = null; let unreadable = false;
    if (callCore) { try { const row = await callCore('worker.get', { worker_id: id }); by = row && row.paused_by; state = row && row.state; } catch { unreadable = true; } }
    if (by == null) { const w = r._worker(id); by = (w && w.paused && w.paused.by) || null; state = state || (w && w.state); }
    if (unreadable && by == null) fail('E_PRECONDITION', `worker_resume: could not read worker ${id}'s row, so who paused it is not known; nothing was done`, { worker_id: id });
    if (state === 'paused' && by != null && !mayResume(by)) fail('E_PAUSED', `worker_resume: worker ${id} was paused by ${by}, and the orchestrator resumes only a worker it paused itself. The operator resumes it: belay resume ${id}`, { worker_id: id, paused_by: by, resumable_by: 'operator' });
  }

  async function resume(args) {
    const id = args.worker_id;
    const r = await manager();
    await codexRefusal('worker_resume', r, id);
    await refuseUnlessMine(id, r);
    let rec;
    try { rec = await bounded(r.resume({ worker_id: id, by: by(), message: args.message === undefined ? null : args.message }), bound(), () => ({ late: true })); } catch (e) { rewrite('worker_resume', id, e, r); }
    if (rec.late) return { worker_id: id, resumed: false, in_flight: true, note: 'the relaunch is still running and carries on; check status' };
    const w = r._worker(id);
    const out = {
      worker_id: id, resumed: !!rec.resumed, state: (rec.worker && rec.worker.state) || (w && w.state) || null, branch: rec.branch, reason: rec.reason,
      old_pid: rec.old_pid, new_pid: rec.new_pid, session_id: rec.session_id,
      paused_by: rec.paused_by, paused_for_ms: rec.paused_for_ms, turn_was_cut: !!rec.interrupted, resumed_by: rec.resumed_by,
      message_sent: args.message !== undefined && args.message !== null,
      ...(rec.lease ? { lease: rec.lease } : {}),
    };
    const task = await taskNote(r, id, true);
    if (task) out.task = task;
    return args.view === 'debug' ? { ...out, receipt: rec } : out;
  }

  // worker_stop's guard (belay-mcp.cjs, policy-wire.cjs): a stop of a worker paused by anyone but the orchestrator is refused (pause-owner.cjs).
  const guardStop = async (id) => {
    const r = await manager();
    return require('../run/pause-owner.cjs').refuseStopOfOthersPause(callCore ? (x) => callCore('worker.get', { worker_id: x }) : async () => null, id, 'worker_stop', typeof r._worker === 'function' ? r._worker(id) : null);
  };

  return { pause, resume, guardStop };
}

module.exports = { TOOLS, createPauseTools, CODEX_WORDS };
