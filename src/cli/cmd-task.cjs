'use strict';
// cmd-task.cjs — build step 6a-2, design item 2. CLI
// slice, mode C: `task assign` reaches the run process over its own control pipe for task.assign, never
// elects. The contract is in src/cli/belay.cjs: run(ctx) -> { code, text, json }, never printing, never
// calling process.exit. One subcommand this step: `assign`; an unknown subcommand is a usage error
// naming it.
//
// 6a-2 fix round: --run is gone. A lease's run_id is its task's (methods-task.cjs, design item 1), so
// this file no longer resolves a run id to stamp a write with — it opens one core as role operator,
// run_id 'cli' (as every other CLI command does), reads task.get through the same mode-C connection the
// write uses, and reports the task row's run_id, never an argument's.

const C = require('./config.cjs');
const { openCore } = require('../core/index.cjs');
const { callWorkerAdapter, stopBoundMs, messageBoundMs } = require('./adapter-pipe.cjs');

function usageError(message) {
  return {
    code: 2,
    text: `belay task: ${message}\n\nusage: belay task assign <task-id> <worker-id> [--ttl <ms>] [--data <dir>] [--json]\n`,
    json: { error: message },
  };
}

function parseAssignArgs(argv) {
  let ttlMs;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--ttl') {
      const v = argv[i += 1];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) <= 0) return { error: '--ttl needs a positive integer number of milliseconds' };
      ttlMs = Number(v);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    rest.push(a);
  }
  if (rest.length !== 2) return { error: `belay task assign needs exactly two arguments, a task id and a worker id; got ${rest.length}` };
  return { taskId: rest[0], workerId: rest[1], ttlMs };
}

// The answer, then the other work of the previous holder whose checks were cut when it had to be stopped.
function renderText(receipt) {
  const s = receipt.previous_holder;
  const n = s && s.not_sent_on, sh = s && s.shares_tree && s.shares_tree.waiting ? s.shares_tree : null; // sh: it still holds work in the directory the task is worked in, and does not go on with it
  const left = n ? `${s.worker_id} was not told to go on with ${n.tasks.join(', ')}, which it still holds${sh ? ` in ${sh.path}, the directory the new holder works in` : ''}: ${n.reason}. ${n.paused ? 'It is told when it is resumed' : n.restarting ? 'It is told when it has restarted' : `Tell it with: belay message ${s.worker_id} "go on with your work"`}\n` : '';
  return assignText(sh ? { ...receipt, previous_holder: { ...s, shares_tree: undefined } } : receipt) + left + (s ? require('./not-checked.cjs').line(s.not_checked, s.how === 'stopped') : '');
}

function assignText(receipt) {
  if (!receipt.assigned) return `belay task assign: ${receipt.reason || receipt.error.message}\n`;
  const l = receipt.new_lease;
  const s = receipt.previous_holder;
  const told = toldLine(receipt.delivered, l.holder, receipt.task.id);
  const sd = !s ? '' : notStoodDown(s) ? `WARNING: previous holder ${s.worker_id} could not be stood down (${s.because}${s.error ? `; ${s.error.message}` : ''}); it may still be writing: stop it with belay worker kill ${s.worker_id} (by exact pid). Task ${receipt.task.id} is leased to ${l.holder}, which has NOT been told: once ${s.worker_id} has stopped, run this command again, or the orchestrator's task_assign of ${receipt.task.id} to ${l.holder} sends it the task\n` : `previous holder ${s.worker_id}: ${s.how}${s.because ? ` (${s.because})` : ''}${s.how === 'paused' ? `; it stays paused until you run belay resume ${s.worker_id}` : ''}${s.also_stopped ? `; ${s.note}` : ''}${s.shares_tree ? `; it goes on with ${s.shares_tree.still_holds.join(', ')} in ${s.shares_tree.path}, the directory ${l.holder} works in` : ''}\n`;
  return `assigned task ${receipt.task.id} to ${l.holder}: lease ${l.id}, expires ${l.expires_at}; task state ${receipt.task.state}\n${sd}${told}`;
}

const notStoodDown = (s) => !!s && (s.how === 'failed' || s.how === 'no_channel');

// The last run row this data dir knows of, when there is no live owner to ask task.get through — same
// shape and reasoning as cmd-take-control.cjs's lastRunRow (command table §1's mode-C rule: name the
// last run's id and exit reason).
async function lastRunRow(core) {
  try {
    const { runs } = await core.run.list();
    if (!runs || !runs.length) return null;
    const r = runs[0];
    return { id: r.id, epoch: r.epoch, ended_at: r.ended_at, exit_reason: r.exit_reason };
  } catch { return null; }
}

// The worker the assignment took the task from stands down: told, and a running turn cut, over the adapter's pipe (stand-down.cjs). When it could
// not be stood down it may still be writing, so the new holder is not sent the task and the exit code is 1. Null: no worker held it.
// A task the operator had taken: the worker they took it from (core/taken-from.cjs), whose pause may have failed; not when it gets the task back or was relaunched since.
async function standDownOld(core, dataDir, result, taskId, newHolder) {
  const SD = require('../run/stand-down.cjs');
  const from = result.taken_from;
  const old = SD.supersededWorker(result.old_lease, newHolder) || (from && from.worker_id !== newHolder && !from.ended_since ? from.worker_id : null);
  if (!old) return null;
  let w = null;
  try { w = await core.worker.get({ worker_id: old }); } catch { /* the pipe below names a worker it cannot reach */ }
  if (w && (w.state === 'dead' || w.state === 'stopped' || w.state === 'forgotten')) return { worker_id: old, task_id: taskId, how: 'not_running', because: `its row says ${w.state}` };
  // The run manager does the stand-down (stand-down.cjs): background tasks, the notice, the wait for the notice turn, the stop. The pipe carries one call.
  const caller = { role: 'operator', run_id: 'cli', pid: process.pid };
  const r = await callWorkerAdapter(core, dataDir, { workerId: old, method: 'worker.standDown', params: { worker_id: old, task_id: taskId, kind: 'reassigned', to: newHolder, caller }, boundMs: 4 * 5000 + stopBoundMs(10000) });
  if (!r.success) return { worker_id: old, task_id: taskId, how: 'failed', because: r.reason, remedy: `belay worker kill ${old} (by exact pid)`, ...(r.error ? { error: r.error } : {}) };
  const { success: _s, channel: _c, established_by: _e, ...sd } = r;
  return sd;
}

// The new holder is sent its task by its own adapter, as the orchestrator's task_assign sends it (compose.cjs deliverAssigned): a lease alone tells a worker nothing.
// -> the delivery's receipt, { sent: true, ... } or { sent: false, reason }; { sent: null, reason } when the call was made and its answer never came;
// `older_run: true` when the run is of a belay that does not know the call.
async function deliver(core, dataDir, result, taskId, workerId, stoodDown) {
  const caller = { role: 'operator', run_id: 'cli', pid: process.pid };
  const params = { worker_id: workerId, task_id: taskId, new_lease: result.new_lease, ...(result.review ? { review: result.review } : {}), ...(stoodDown ? { previous_holder: stoodDown } : {}), caller };
  const r = await callWorkerAdapter(core, dataDir, { workerId, method: 'worker.deliver', params, boundMs: messageBoundMs() + 30000 }); // the message's own wait, and the reads before it (git's 15 s bound included)
  return r.success ? r.delivered : notDelivered(r);
}

function notDelivered(r) {
  const e = r.error || {}, d = e.detail || {};
  const unanswered = (r.ladder || []).some((x) => x.rung === 5) && (e.code === 'E_TIMEOUT' || (e.code === 'E_OWNER_LOST' && d.sent !== false));
  const older = (e.code === 'E_ARGS' && d.method === 'ticket.issue' && d.verb === 'deliver') || (e.code === 'E_NOT_FOUND' && Array.isArray(d.methods) && !d.methods.includes('worker.deliver'));
  return { sent: unanswered ? null : false, reason: older ? 'the run was started by an older belay, which cannot send a task for this command' : r.reason, ...(older ? { older_run: true } : {}), ...(r.error ? { error: r.error } : {}) };
}

// What the user reads about the new holder, and what to do when it was not, or may not have been, told.
function toldLine(d, holder, taskId) {
  if (!d) return '';
  if (d.sent) return `${holder} was sent the task\n`;
  if (d.sent === null) return `WARNING: ${holder} may not have been told of the task: ${d.reason}. Look at what it does first (belay agents, belay transcript ${holder}): running this command again sends the task a second time if it was told\n`;
  return `WARNING: ${holder} was NOT told of the task: ${d.reason}. It holds the lease but does not know it; ${d.older_run ? `ask the orchestrator to send it, with task_assign of ${taskId} to ${holder}` : 'run this command again to send it'}\n`;
}

async function runAssign(ctx) {
  const parsed = parseAssignArgs(ctx.argv);
  if (parsed.error) return usageError(parsed.error);
  const { taskId, workerId, ttlMs } = parsed;

  const found = C.discover(ctx.cwd);
  const dataDir = C.dataDirOf(found, ctx);

  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
  try {
    let task;
    try {
      task = await core.control('task.get', { task_id: taskId }, { timeoutMs: 5000 });
    } catch (e) {
      if (e.code === 'E_NO_OWNER') {
        const last = await lastRunRow(core);
        const receipt = {
          assigned: false, task_id: taskId, worker_id: workerId, run_id: null, run_id_source: 'none',
          error: { code: e.code, message: e.message, detail: e.detail },
          reason: `no live run: ${e.message}`, last,
        };
        return { code: 1, text: renderText(receipt), json: receipt };
      }
      const receipt = {
        assigned: false, task_id: taskId, worker_id: workerId, run_id: null, run_id_source: 'none',
        error: { code: e.code || 'E_INTERNAL', message: e.message, detail: e.detail },
      };
      return { code: 1, text: renderText(receipt), json: receipt };
    }
    const runId = task.run_id;

    const t0 = Date.now();
    let result;
    try {
      result = await core.control('task.assign', { task_id: taskId, worker_id: workerId, ...(ttlMs ? { ttl_ms: ttlMs } : {}) }, { timeoutMs: 30000 });
    } catch (e) {
      const receipt = {
        assigned: false, task_id: taskId, worker_id: workerId, run_id: runId, run_id_source: 'task row',
        error: { code: e.code || 'E_INTERNAL', message: e.message, detail: e.detail },
      };
      return { code: 1, text: renderText(receipt), json: receipt };
    }
    const ms = Date.now() - t0;
    const stood_down = await standDownOld(core, dataDir, result, taskId, workerId);
    const delivered = notStoodDown(stood_down) ? null : await deliver(core, dataDir, result, taskId, workerId, stood_down);
    const receipt = {
      assigned: true, run_id: runId, run_id_source: 'task row',
      task: result.task, old_lease: result.old_lease, new_lease: result.new_lease, paused_worker: result.paused_worker,
      ...(stood_down ? { previous_holder: stood_down } : {}), ...(delivered ? { delivered } : {}),
      established_by: `task.assign over the owner pipe answered in ${ms} ms`,
    };
    return { code: delivered && delivered.sent === true ? 0 : 1, text: renderText(receipt), json: receipt };
  } finally {
    await core.close();
  }
}

async function run(ctx) {
  const sub = ctx.argv[0];
  if (sub !== 'assign') {
    return usageError(sub === undefined ? 'needs a subcommand: assign' : `unknown subcommand ${sub}; the only one this step has is assign`);
  }
  return runAssign({ ...ctx, argv: ctx.argv.slice(1) });
}

module.exports = { run, renderText };
