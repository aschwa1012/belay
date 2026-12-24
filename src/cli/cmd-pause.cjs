'use strict';
// cmd-pause.cjs — build step 6e-4, design item 6, ADR 0023
// amendment 2, extended by build step 6f (ADR 0023 amendment 3 decision 6) with the run form.
// `belay pause <id>` and `belay resume <id> [--message <text>]` first try `worker.get`; on E_NOT_FOUND
// they read `run.list` and, if a run row has that id, take the run form through `core.control`.
// Both mode C, `ctx.command` picking the verb (the shape of cmd-message.cjs). run(ctx) ->
// { code, text, json }, never printing, never exiting.

const fs = require('fs');
const C = require('./config.cjs');
const { openCore } = require('../core/index.cjs');
const { callWorkerAdapter, pauseBoundMs, resumeBoundMs } = require('./adapter-pipe.cjs');
const { RESUME_WARM_MS, RESUME_MARGIN_MS } = require('./embedder-bounds.cjs');

const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000; // the manager's own default (src/run/pause.cjs), unexposed here
const DEFAULT_EXIT_TIMEOUT_MS = 10000;

// build step 6f design item 7: the run form's own bound, computed from `n`, the run's live workers
// read from `worker.list` before the call.
function runPauseBoundMs(n, T) { return 5000 + 2 * n * pauseBoundMs(undefined, undefined, T) + 30000 + 5000; }
function runResumeBoundMs(n, T) { return 2 * n * resumeBoundMs(T) + 30000 + 5000; }

function usageError(command, message) {
  const usage = command === 'pause'
    ? 'usage: belay pause <worker-id|run-id> [--data <dir>] [--json]\n'
    : 'usage: belay resume <worker-id|run-id> [--message <text>] [--embedder keyword|off] [--budget <usd>|--task-budget <task-id> <usd>|--over-budget] [--data <dir>] [--json]\n\n  --budget, --task-budget, --over-budget  (run form, a run paused because a budget was reached) resume with a raised run or task\n                          limit, or with the breached limit no longer enforced; the choice is recorded on the run row (operator only)\n  --embedder keyword|off  (run form, a run paused by an embedder failure) choose how the run goes on: keyword ranks by keywords only,\n                          off turns notes off; the choice is also written to the config file as memory.on_embedder_failure\n';
  return { code: 2, text: `belay ${command}: ${message}\n\n${usage}`, json: { error: message } };
}

function parseArgs(command, argv) {
  const positionals = [];
  let message = null;
  let embedder = null;
  const budget = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--budget' || a === '--task-budget' || a === '--over-budget') {
      if (command === 'pause') return { error: `${a} is not an option of belay pause` };
      const r = require('./resume-budget.cjs').parseFlag(a, argv, i, budget);
      if (r.error) return { error: r.error };
      i = r.next;
      continue;
    }
    if (a === '--embedder') {
      if (command === 'pause') return { error: '--embedder is not an option of belay pause' };
      const v = argv[i + 1];
      if (v === undefined) return { error: '--embedder needs a value: keyword or off' };
      const m = require('../core/embedder-mode.cjs').normalize(v);
      if (m !== 'keyword' && m !== 'off') return { error: `--embedder must be keyword or off (or leave it out and fix the embedder), not ${v}` };
      embedder = m;
      i += 1;
      continue;
    }
    if (a === '--message') {
      if (command === 'pause') return { error: '--message is not an option of belay pause' };
      const v = argv[i + 1];
      if (v === undefined) return { error: '--message needs a value' };
      message = v;
      i += 1;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    positionals.push(a);
  }
  if (positionals.length !== 1) return { error: `belay ${command} needs exactly one argument, a worker or run id; got ${positionals.length}` };
  if (Object.keys(budget).length > 1) return { error: 'give one of --budget, --task-budget and --over-budget' };
  return { id: positionals[0], message, embedder, budget };
}

function bgText(tasks) {
  if (!tasks || !tasks.length) return 'no background tasks';
  return `${tasks.length} background task(s) stopped (${tasks.map((t) => `${t.task_id} ${t.status_after}`).join(', ')})`;
}

function renderPauseText(receipt) {
  if (!receipt.paused) return `belay pause: ${receipt.reason}\n`;
  if (receipt.already) {
    const at = new Date(receipt.paused_at).toISOString();
    return `worker ${receipt.worker_id} already paused by ${receipt.paused_by} at ${at}; session ${receipt.session_id}\n`;
  }
  const cache = receipt.cache_deadline ? new Date(receipt.cache_deadline.at).toISOString() : 'unknown';
  const killedPart = receipt.descendants && receipt.descendants.killed_after_exit.length
    ? `; killed ${receipt.descendants.killed_after_exit.length} surviving descendant(s)` : '';
  return `worker ${receipt.worker_id} parked: ${receipt.interrupted ? 'interrupted a running turn' : 'no turn was running'}; `
    + `${bgText(receipt.background_tasks)}; process exited in ${receipt.exit.ms_after_close} ms (${receipt.exit.graceful ? 'graceful' : 'killed'})`
    + `${killedPart}; session ${receipt.session_id} kept; cache deadline ${cache} (not enforced) (${receipt.established_by})\n`;
}

function renderResumeText(receipt) {
  if (!receipt.resumed) return `belay resume: ${receipt.reason}\n`;
  return `worker ${receipt.worker_id} resumed on its ${receipt.branch} branch after ${receipt.paused_for_ms} ms: `
    + `new pid ${receipt.new_pid}, session ${receipt.session_id}; sent ${receipt.text_bytes} bytes (${receipt.established_by})\n`;
}

// build step 6f design item 7: one line per fact — the interrupt, each worker, not_paused,
// already_parked, the timeout.
function renderRunPauseText(receipt) {
  if (!receipt.paused) return `belay pause: ${receipt.reason}\n`;
  if (receipt.already) return `run ${receipt.run_id} already paused by ${receipt.run.paused_by} at ${new Date(receipt.run.paused_at).toISOString()}\n`;
  const lines = [`run ${receipt.run_id} paused`];
  const i = receipt.interrupt;
  lines.push(i ? `orchestrator interrupt: sent ${i.sent}, ${i.response_subtype || 'no response'} in ${i.response_ms == null ? 'n/a' : i.response_ms + ' ms'}, turn_ended ${i.turn_ended}` : 'orchestrator interrupt: none');
  for (const w of receipt.workers || []) lines.push(`worker ${w.worker_id}: parked`);
  for (const w of receipt.not_paused || []) lines.push(`worker ${w.worker_id}: not paused (${w.error && w.error.code}: ${w.error && w.error.message})`);
  for (const id of receipt.already_parked || []) lines.push(`worker ${id}: already parked`);
  lines.push(receipt.timeout ? `timeout: ${receipt.timeout.remaining_ms} ms remained, clock stopped` : 'timeout: none');
  lines.push('');
  return lines.join('\n');
}

function renderRunResumeText(receipt) {
  if (!receipt.resumed) return `belay resume: ${receipt.reason}\n`;
  const lines = [`run ${receipt.run_id} resumed after ${receipt.span_ms} ms`];
  if (receipt.embedder_choice) {
    const s = receipt.embedder_setting;
    lines.push(`embedder: the run goes on as ${receipt.embedder_choice}${receipt.embedder_choice === 'off' ? ' (notes are off for the run)' : ' (keyword-only ranking)'}; ${s && s.path ? `written to ${s.path} as memory.on_embedder_failure (was ${s.old || 'unset'})` : `NOT written to the config file: ${s && s.error ? s.error.message : 'unknown'}`}`);
  }
  if (receipt.budget_choice) lines.push(`budget: ${receipt.budget_choice.over_budget ? 'the breached limit is no longer enforced for this run' : receipt.budget_choice.task_budget ? `task ${receipt.budget_choice.task_budget.task_id} limit raised to $${receipt.budget_choice.task_budget.usd}` : `run limit raised to $${receipt.budget_choice.budget} est.`}; recorded on the run row`);
  for (const w of receipt.workers_resumed || []) lines.push(`worker ${w.worker_id}: resumed`);
  for (const id of receipt.relaunch_pending || []) lines.push(`worker ${id}: parked until the orchestrator makes its first belay call, then relaunched`); // the run was started again with --continue (carried-pause.cjs)
  for (const w of receipt.left_parked || []) {
    // item 1 (ADR 0023 amendment 4 decision 3): two more reasons in their own words, alongside the two
    // 6i already rendered (kept verbatim: tests/cli/run-pause-3.test.cjs's (h3)/(h4) assert their text).
    const why = w.already_parked ? ' (already parked before this pause)'
      : w.re_paused ? ' (paused again, by another identity, after this pause began)'
      : w.not_this_pause ? ' (paused, but not by this pause)'
      : w.park_unconfirmed ? ` (this pause's park was not confirmed; try belay resume ${w.worker_id})`
      : w.error ? ` (${w.error.code}: ${w.error.message})` : '';
    lines.push(`worker ${w.worker_id}: left parked${why}`);
  }
  lines.push(`held wakes delivered: ${(receipt.held_wakes || []).length}`);
  lines.push(receipt.timeout ? `timeout: re-armed for ${receipt.timeout.armed_ms} ms` : 'timeout: none');
  lines.push('');
  return lines.join('\n');
}

// item 1 (ADR 0023 amendment 4 decision 3): a park_unconfirmed entry exits 1 as an error entry does —
// exported so tests/cli/run-pause-4.test.cjs's (h10) can assert it without a real run process.
function resumeHadErrors(result) {
  return Array.isArray(result.left_parked) && result.left_parked.some((w) => w.park_unconfirmed || (w.error && !w.already_parked));
}

async function workerForm(core, dataDir, command, id, msgText) {
  const key = command === 'pause' ? 'paused' : 'resumed';
  const render = command === 'pause' ? renderPauseText : renderResumeText;
  const caller = { role: 'operator', run_id: 'cli', pid: process.pid };
  let result;
  if (command === 'pause') {
    result = await callWorkerAdapter(core, dataDir, {
      workerId: id, method: 'worker.pause', params: { worker_id: id, caller },
      boundMs: pauseBoundMs(DEFAULT_INTERRUPT_TIMEOUT_MS, DEFAULT_EXIT_TIMEOUT_MS),
    });
  } else {
    const params = { worker_id: id, caller };
    if (msgText != null) params.message = msgText;
    result = await callWorkerAdapter(core, dataDir, { workerId: id, method: 'worker.resume', params, boundMs: resumeBoundMs() });
  }
  const { success, ...rest } = result;
  const receipt = { ...rest, [key]: success };
  const pm = command === 'pause' ? require('./pause-means.cjs').means(id, receipt) : null;
  if (pm) receipt.pause_means = pm;
  return { code: success ? 0 : 1, text: render(receipt) + (pm ? `${receipt.taken_over_from ? `took over the pause from ${receipt.taken_over_from}\n` : ''}${pm.note}\n` : ''), json: receipt };
}

// build step 6f design item 7: `belay pause <run-id>`/`belay resume <run-id>` over the owner's pipe.
async function runForm(core, command, run, msgText, embedder, cwd, budget = {}) {
  if (embedder && command === 'resume' && !/embedder-failure [(]/.test(run.paused_by || '')) {
    const receipt = { run_id: run.id, resumed: false, reason: `--embedder is a choice for a run paused by an embedder failure, and this run was not (paused_by: ${run.paused_by || 'not paused'}); nothing was changed` };
    return { code: 2, text: renderRunResumeText(receipt), json: receipt };
  }
  if (Object.keys(budget).length && !/\[budget [(]/.test(run.paused_by || '')) {
    const receipt = { run_id: run.id, resumed: false, reason: `the budget options are for a run paused because a budget was reached, and this run was not (paused_by: ${run.paused_by || 'not paused'}); nothing was changed` };
    return { code: 2, text: renderRunResumeText(receipt), json: receipt };
  }
  if (command === 'resume' && msgText != null) return usageError('resume', '--message is not an option of a run resume');
  if (run.ended_at != null) {
    const receipt = { run_id: run.id, [command === 'pause' ? 'paused' : 'resumed']: false, reason: `run ${run.id} has already ended (ended_at ${run.ended_at}, ${run.exit_reason})`, ended_at: run.ended_at };
    return { code: 1, text: (command === 'pause' ? renderRunPauseText : renderRunResumeText)(receipt), json: receipt };
  }
  const { workers } = await core.worker.list({});
  // design item 9 (adapter-pipe.cjs's own bound formula, cmd-pause.cjs:129): `n` is the workers the call
  // would actually act on — live ones to park for a pause, already-parked ones a resume might relaunch —
  // never the other verb's own count.
  const nLive = workers.filter((w) => w.run_id === run.id && (w.state === 'starting' || w.state === 'running') && w.pid_alive === true).length;
  const nParked = workers.filter((w) => w.run_id === run.id && w.state === 'paused').length;
  const n = command === 'pause' ? nLive : nParked;
  const method = command === 'pause' ? 'run.pause' : 'run.resume';
  // ADR 0034: resuming an embedder-failure pause first re-loads the model in the run's owner, which can take up to
  // RESUME_WARM_MS; without it the CLI would report a failure for a resume that went on to take effect.
  const embedderPause = command === 'resume' && /embedder-failure [(]/.test(run.paused_by || '');
  const boundMs = command === 'pause' ? runPauseBoundMs(n) : runResumeBoundMs(n) + (embedderPause ? RESUME_WARM_MS + RESUME_MARGIN_MS : 0);
  const render = command === 'pause' ? renderRunPauseText : renderRunResumeText;
  const key = command === 'pause' ? 'paused' : 'resumed';
  try {
    const result = await core.control(method, { run_id: run.id, ...(embedder ? { embedder } : {}), ...budget }, { timeoutMs: boundMs });
    const receipt = { run_id: run.id, [key]: true, ...result, ...(Object.keys(budget).length ? { budget_choice: budget } : {}) };
    // ADR 0034 amendment 1: the choice persists. It is written only after the run took it (the resume succeeded), to the config file's
    // memory.on_embedder_failure, so a later run starts in the same mode; a write that fails is named and does not undo the resume.
    if (embedder) {
      receipt.embedder_choice = embedder;
      // The config is the RUN's own project's (run.project_dir, written by the launching attach), never the folder the CLI happens to
      // run from. When no config exists there one is created in that project root, and the receipt names the path.
      if (!run.project_dir) {
        receipt.embedder_setting = { error: { code: 2, message: `run ${run.id} records no project directory (it was started before runs recorded one), so no config file was written; set it with belay settings memory.on_embedder_failure ${embedder} from the project` } };
      } else {
        // The settings CLI's validated writer, pointed at the run's project: it reads the config found from there and creates it at the project root.
        const w = require('./cmd-settings.cjs').writeSetting(C.discover(run.project_dir), 'memory.on_embedder_failure', embedder, { cwd: run.project_dir });
        receipt.embedder_setting = w.code === 0
          ? { path: w.json.path, created: w.json.created, old: w.json.old.value, new: w.json.new.value }
          : { error: { code: w.code, message: (w.json && w.json.error) || String(w.text).trim() } };
      }
    }
    // design item 9: exits 1 when the orchestrator was mid-turn and its interrupt was not confirmed, as
    // the worker form does, and when a run resume left a worker parked on an actual error (not merely
    // already_parked before this pause) — a resume that did not fully succeed is not a clean 0.
    const interruptUnconfirmed = command === 'pause' && result.interrupt
      && result.interrupt.turn_was_running === true && result.interrupt.turn_ended !== true;
    const resumeFailed = command === 'resume' && resumeHadErrors(result);
    return { code: interruptUnconfirmed || resumeFailed ? 1 : 0, text: render(receipt), json: receipt };
  } catch (e) {
    const reason = e.code === 'E_NOT_FOUND' && e.detail && e.detail.controls
      ? `a run pause exists only for a headless run or an interactive run; its workers can be paused one by one (this owner is not a belay run process)`
      : e.message;
    const receipt = { run_id: run.id, [key]: false, reason, error: { code: e.code, message: e.message, detail: e.detail } };
    // A resume that lands after this call timed out still changes the run's mode, but this process writes no config for it.
    if (embedder) {
      receipt.embedder_setting = { not_written: 'the resume was not confirmed, so no config file was written; if it lands later the run takes the mode and the config stays as it was' };
      receipt.reason = `${receipt.reason}; no config file was written, and a resume that lands later changes the run's mode without one`;
    }
    return { code: 1, text: render(receipt), json: receipt };
  }
}

async function run(ctx) {
  const command = ctx.command; // 'pause' or 'resume', per belay.cjs's COMMANDS table
  const parsed = parseArgs(command, ctx.argv);
  if (parsed.error) return usageError(command, parsed.error);
  const { id, message: msgText, embedder, budget } = parsed;
  const key = command === 'pause' ? 'paused' : 'resumed';
  const renderWorker = command === 'pause' ? renderPauseText : renderResumeText;

  const found = C.discover(ctx.cwd);
  const dataDir = C.dataDirOf(found, ctx);

  // Mode C: never creates the data dir.
  if (!fs.existsSync(dataDir)) {
    const receipt = { worker_id: id, [key]: false, reason: `no such data dir: ${dataDir}`, error: null, ladder: [], last: null };
    return { code: 1, text: renderWorker(receipt), json: receipt };
  }

  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
  try {
    // Try the worker form first (rung 1 of its own ladder is worker.get). Only a rung-1 failure —
    // the id names no worker at all, or its row is forgotten — is worth trying the run form for;
    // any deeper failure (a dead adapter, E_BUSY, …) really is about a worker and is returned as-is.
    const wr = await workerForm(core, dataDir, command, id, msgText);
    if (wr.json[key] === true) return wr;
    if (!Array.isArray(wr.json.ladder) || wr.json.ladder.length !== 1) return wr;

    let runRow = null;
    try {
      const { runs } = await core.run.list();
      runRow = runs.find((r) => r.id === id) || null;
    } catch { /* the run read itself failed; fall through to the worker's own refusal below */ }
    if (runRow) return await runForm(core, command, runRow, msgText, embedder, ctx.cwd, budget);
    if (embedder) return usageError(command, `--embedder names a run, and ${id} is not one`);
    if (Object.keys(budget).length) return usageError(command, `the budget options name a run, and ${id} is not one`);

    // Neither a worker nor a run: design item 7's "naming both reads", built on the worker form's own
    // natural refusal (which already names the worker read) rather than a shape of its own.
    wr.json.reason = `${wr.json.reason}; and no run has id ${id} either`;
    wr.text = renderWorker(wr.json);
    return wr;
  } finally {
    if (core.isOwner()) { try { await require('./release-owner.cjs').releaseOwnerOf(core); } catch { /* best effort */ } }
    await core.close();
  }
}

// build step 6i fix round (should-fix, item 4): exported so tests/cli/run-pause-3.test.cjs's (h3)/(h4)
// can assert the rendered line, not only the receipt's own fields, for a wording a planted revert could
// otherwise change unnoticed.
module.exports = { run, runPauseBoundMs, runResumeBoundMs, renderRunResumeText, resumeHadErrors };
