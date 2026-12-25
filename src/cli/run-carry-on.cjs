'use strict';
// run-carry-on.cjs — `belay run ... --continue <run-id>`: a run that has ended, or whose process died, goes on under its own id with a new
// orchestrator. The core keeps the run's tasks, plans, reviews and branches (run.attach opens a new epoch); this file is what the command adds: the flag,
// the refusals made before anything is spawned, what the new orchestrator is told, and the workers a pause had parked when the run ended.
// The run id comes from the user's command line; nothing here takes one from an orchestrator.

const fs = require('node:fs');
const path = require('node:path');
const G = require('../core/git.cjs');
const RB = require('../core/run-budget.cjs');
const { SOFT_THRESHOLD } = RB;

const NAMED = 30; // the tasks the orchestrator is told by name; it lists the rest itself
const HOW = 'belay run [<spec.json>] [--interactive] --continue <run-id>';

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// `--continue`, `--continue <run-id>` or `--continue=<run-id>` -> { given, id, rest: the other arguments }. The flag may stand before the spec path, so the word
// after it is the run id only when another spec path is there, or when it does not look like one (no .json, and no such file).
function takeContinue(argv, cwd) {
  const at = argv.findIndex((a) => a === '--continue' || a.startsWith('--continue='));
  if (at < 0) return { given: false, id: null, rest: argv };
  const without = (n) => argv.slice(0, at).concat(argv.slice(at + n));
  if (argv[at] !== '--continue') return { given: true, id: argv[at].slice('--continue='.length), rest: without(1) };
  const next = argv[at + 1];
  if (next === undefined || next.startsWith('-')) return { given: true, id: null, rest: without(1) };
  const others = without(2).filter((a, i, all) => !a.startsWith('-') && all[i - 1] !== '--effort');
  const isId = others.length > 0 || !(/\.json$/i.test(next) || isFile(path.resolve(cwd, next)));
  return isId ? { given: true, id: next, rest: without(2) } : { given: true, id: null, rest: without(1) };
}

// Before the data folder is created -> a usage error, or null. A bare flag needs the spec's run_id: without one it would start another run.
function refuseEarly({ flag, runIdGiven, dataDir }) {
  if (!flag.given) return null;
  if (flag.id === null) return runIdGiven ? null : `--continue needs the run to carry on, and the spec names no run_id: ${HOW}. \`belay status\` names the last run`;
  return isFile(`${dataDir}/memory.db`) ? null : `there is no run ${flag.id} to carry on: ${dataDir} holds no belay store. Run this in the project's folder, or name its data folder with --data`;
}

const usd = (n) => `$${(Math.ceil(n * 100) / 100).toFixed(2)}`;
const fold = (p) => path.resolve(String(p)).split('\\').join('/').toLowerCase();

// With the store open and nothing spawned -> the refusal text, or null. `id`: the one on the command line, null for a spec's own.
async function refusalOf({ core, runId, id, projectDir, limit: given }) {
  const { run, epochs } = await core.run.get();
  if (!run) return id === null ? null : `there is no run ${runId} in this project's store, so there is nothing to carry on; \`belay status\` names the last run`;
  if (id !== null && run.project_dir && fold(run.project_dir) !== fold(projectDir)) return `run ${runId} belongs to ${run.project_dir}, not to ${projectDir}: start it again from that folder`;
  // Past the threshold the plan refuses each step that sends work, for good, before the budget guard's pause can land. A run that never ended keeps its own budget record.
  // The limit is the one the attach will write: a raise or an override made at a resume goes on with the run. What earlier orchestrators reported counts, as in the guard (budget-guard.cjs).
  const limit = RB.attachLimit({ budget_usd: given }, run, false), over = JSON.parse(RB.attachRecord({ budget_usd: given }, run) || '{}').overrides;
  if (run.ended_at != null && limit != null && !(over && over.run)) {
    const earlier = require('../core/run-lives.cjs').earlierFrom(epochs, { all: true });
    const spent = (await core.usage.spend({})).usd + (earlier ? earlier.usd : 0);
    if (spent >= SOFT_THRESHOLD * limit) return `run ${runId} has already spent ${usd(spent)}, and with a budget of ${usd(limit)} it would pause at once: set "budget_usd" above ${usd(spent / SOFT_THRESHOLD)}, then start it again`;
  }
  return null;
}

// The refusal as `belay run`'s result (the owner is shut down, nothing was spawned), or null to go on.
async function refuse({ core, flag, refusal, renderText, ...rest }) {
  const message = flag.given ? await refusalOf({ core, id: flag.id, ...rest }) : null;
  if (!message) return null;
  const receipt = refusal(message, process.pid, 'the run --continue names was read before anything was started');
  receipt.store.shutdown = await core.shutdownOwner().catch((e) => ({ error: (e && e.message) || String(e) }));
  return { code: 1, text: renderText(receipt), json: receipt };
}

// Text from the store or another program, as one short line inside quotes or a list.
const line = (s, max = 200) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, max);

const CLAIMS_LIFE = new Set(['starting', 'running', 'idle', 'stopping']);
function workerWords(w) {
  if (!w) return 'not in the store';
  if (w.state === 'paused') return 'parked';
  if (CLAIMS_LIFE.has(w.state)) return w.pid_alive === true ? w.state : 'its process is gone';
  return w.state;
}

// The branches of each repository, read once: Map(repo -> Set, or null when git did not say).
async function branchesOf(repos) {
  const out = new Map();
  for (const repo of repos) {
    const r = await G.run(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).catch(() => ({ ok: false }));
    out.set(repo, r.ok ? new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) : null);
  }
  return out;
}

// The workers the plan will bring back in the life about to start -> [{ worker, task }], by the rule of the step that does it (run/policy-return.cjs). The rows are still the
// earlier life's: a worker whose process is gone though its row says it runs is one the attach is about to write dead.
async function returning(core, runId, tasks, workers) {
  try {
    const PW = require('../run/policy-wakes.cjs'), KM = require('../core/kill-mark.cjs'), now = Date.now(), dir = core.dataDir;
    const steps = await require('../run/run-digest.cjs').listSteps(core, runId);
    const { integrations } = await core.integration.list({ run_id: runId });
    const halted = PW.haltedIds(PW.derive({ runId, tasks, integrations, steps, failures: [] }), tasks);
    const ended = workers.map((w) => (CLAIMS_LIFE.has(w.state) && w.pid_alive === false ? { ...w, state: 'dead', exited_at: now } : w));
    return require('../run/policy-return.cjs').list({ runId, tasks, steps, workers: ended, life: { epoch: 0, since: now }, ...(dir ? { isKilled: (w) => KM.isKilled(dir, w.id, w.pid, w.pid_created) } : {}) })
      .filter((c) => !halted.has(c.task_id)).map((c) => ({ worker: c.worker, task: c.task_id }));
  } catch { return []; } // not told: the orchestrator sees it in status
}

const STATE = { open: 'open, nobody holds it', assigned: 'under way', released: 'handed back, not settled', refuted: 'done, but its review refuted it', 'not reviewed': 'done, not reviewed' };

// The section the new orchestrator's prompt ends with, from the rows as the earlier life left them; null when the run has no row (nothing to carry on). The
// core settles a dead worker's rows only at the attach, after the prompt is written, so whether a worker lives is read here from its pid.
async function sectionOf({ core, runId }) {
  const { run } = await core.run.get();
  if (!run) return null;
  const tasks = ((await core.task.list({})).tasks || []).filter((t) => t.run_id === runId);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const workers = new Map(((await core.worker.list({ states: require('../core/schema.cjs').WORKER_STATES })).workers || []).map((w) => [w.id, w]));
  const left = await require('./run-continue.cjs').leftOf(core, runId);
  const expired = ((await core.permission.list({ states: ['expired'], run_id: runId })).requests || []).filter((r) => r.kind === 'merge' && r.verdict_by === 'run.end');
  const has = (t) => t.worktree && t.worktree.path && !t.worktree.removed_at;
  const branches = await branchesOf(new Set(tasks.map((t) => t.worktree && t.worktree.repo).filter(Boolean)));

  const describe = ({ task, why }) => {
    const t = byId.get(task), bits = [STATE[why] || line(why)];
    const lease = t.lease || t.last_lease, wt = t.worktree;
    if (lease && lease.holder_role === 'worker') bits.push(`${t.lease ? 'held by' : 'last held by'} ${line(lease.holder, 64)} (${workerWords(workers.get(lease.holder))})`);
    if (wt && wt.branch) {
      const known = branches.get(wt.repo);
      bits.push(`branch ${line(wt.branch)}${known && !known.has(wt.branch) ? ', WHICH NO LONGER EXISTS' : ''}`);
      if (has(t) && !fs.existsSync(wt.path)) bits.push('ITS TREE IS NO LONGER ON DISK, so no worker can go on in it');
    }
    return `- ${line(task, 80)}: ${bits.join('; ')}`;
  };
  const open = left ? left.unfinished.filter((x) => byId.has(x.task)) : [];
  const loose = left ? left.loose.filter((x) => x.facts.includes('not merged') && !open.some((o) => o.task === x.task)) : [];
  const done = tasks.filter((t) => t.state === 'done').length;
  const into = `belay/integrate/${runId}`;
  const lost = !!left && left.merged_any && [...branches.values()].every((b) => b && !b.has(into));

  const out = ['## This run goes on', '',
    `This is not a new run. Run ${runId} was started before with this brief (the user may have changed the brief since), and you are its new orchestrator. ${run.ended_at != null
      ? `It ended at ${new Date(run.ended_at).toISOString()}; belay recorded this reason: "${line(run.exit_reason, 300)}".`
      : 'Its process ended without recording an end (a crash, a restart of the computer or a closed window).'} Its tasks, plans, reviews and branches are still there.`, ''];
  if (!left) out.push('Its tasks could not be summed up here: read them with `mcp__belay__task_list`.');
  else if (!tasks.length) out.push('It made no task before it ended.');
  else {
    out.push(`It has ${tasks.length} task${tasks.length === 1 ? '' : 's'}, ${done} done.${left.merged_any && !lost ? ` Merged work is on ${into}.` : ''}`);
    if (open.length) out.push('Unfinished:', ...open.slice(0, NAMED).map(describe), ...(open.length > NAMED ? [`- and ${open.length - NAMED} more`] : []));
    if (loose.length) out.push(`Done and not merged by belay: ${loose.slice(0, NAMED).map((x) => line(x.task, 80)).join(', ')}${loose.length > NAMED ? ` and ${loose.length - NAMED} more` : ''}.`);
  }
  if (lost) out.push(`The branch ${into} is gone. A new merge would make it again WITHOUT the work merged before: find out where that work is before you merge.`);
  if (expired.length) out.push('A merge that waited for the user\'s approval expired when the run ended. If it is still wanted, call `mcp__belay__integrate` again.');
  const back = await returning(core, runId, tasks, [...workers.values()]);
  if (back.length) out.push('', `belay is bringing these workers back by itself, on their own sessions: ${back.slice(0, NAMED).map((b) => `${line(b.worker, 64)} (task ${line(b.task, 80)})`).join(', ')}${back.length > NAMED ? ` and ${back.length - NAMED} more` : ''}. Leave them and their tasks alone; you are woken if one cannot come back.`);
  out.push('',
    'Before anything else, call `mcp__belay__task_list` and `mcp__belay__status`; belay does not tell you again what it told the earlier orchestrator, and `blocked_by` says what holds a task. Then:',
    '- Do not create a task again that exists. Create only what the brief asks for and no task covers.',
    `- ${back.length ? 'Any other' : 'A'} task held by a stopped worker: \`mcp__belay__worker_restart\` brings the worker back on its session and the task goes on. Or give the task to another worker with \`mcp__belay__task_assign\`. Never both. The same for an open task whose worker died.`,
    '- A worker parked by the run\'s own pause is brought back by belay after your first belay call: leave its task with it. One the user paused stays parked until the user resumes it.',
    '- A task handed back and not settled: `mcp__belay__task_evaluate`, unless its plan is already at work on it.',
    '- A review holds only for the commit it judged; belay checks that when it merges.');
  return out.join('\n');
}

// The brief, then the section. A section that cannot be built never stops the run: the orchestrator is still told that the run goes on.
async function promptWith({ core, runId, promptText }) {
  let section;
  try { section = await sectionOf({ core, runId }); } catch { section = `## This run goes on\n\nThis is not a new run: run ${runId} was started before with this brief. Before anything else, call \`mcp__belay__task_list\` and \`mcp__belay__status\`, and do not create a task again that exists.`; }
  return section ? `${String(promptText).replace(/\s+$/, '')}\n\n${section}\n` : promptText;
}

// The earlier life's receipt keeps its own name; this life writes run.json again.
function keepReceipt(orchestratorDir) {
  const file = `${orchestratorDir}/run.json`;
  try {
    const { store } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const epoch = Number(store && store.attach && store.attach.epoch) || 1;
    let to = `${orchestratorDir}/run-${epoch}.json`;
    for (let n = 2; fs.existsSync(to); n += 1) to = `${orchestratorDir}/run-${epoch}-${n}.json`;
    fs.renameSync(file, to);
  } catch { /* no earlier receipt, or not readable: this life's replaces it */ }
}

// What the run's own pauses ever parked, newest first. The end of a run clears its pause from the row, but the workers stay parked and hold the next life
// open, and that life can end too before they are back, so the whole history is read (`epochs`: run.get's, before the attach). It is safe to name a park
// that is long over: resume-set.cjs takes only a worker whose row still carries that very pause, so one paused again since is not touched.
function runParks(epochs) {
  const parked = [];
  for (const r of (epochs || []).slice().reverse()) {
    let p = r.pause_parks;
    try { if (typeof p === 'string') p = JSON.parse(p); } catch { p = null; }
    if (p && Array.isArray(p.parked)) parked.push(...p.parked);
  }
  return { parked, already_parked: [], unconfirmed: [] };
}

// The last step before the launch, while the rows are still the earlier life's -> { promptText (what the orchestrator is sent), parks (runParks, or
// null: a new run, or one that died while paused, whose pause is still on its row and is resumed as such: run-pause.cjs adopt), lastSession (what the
// interactive session before this one cost: run-orch-cost.cjs; read before keepReceipt renames the receipt that can name its transcript), history
// (run-history.cjs: where the wakes begin; absent for a new run) }.
async function prepare({ core, runId, promptText, orchestratorDir }) {
  const { run, epochs } = await core.run.get();
  if (!run) return { promptText, parks: null, lastSession: null };
  const lastSession = await require('./run-orch-cost.cjs').lastSession({ core, runId, orchestratorDir });
  keepReceipt(orchestratorDir);
  return { promptText: await promptWith({ core, runId, promptText }), parks: run.paused_at == null ? runParks(epochs) : null, lastSession, history: await require('../run/run-history.cjs').read(core, runId) };
}

module.exports = { takeContinue, refuseEarly, refuse, prepare, sectionOf };
