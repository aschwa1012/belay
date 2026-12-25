'use strict';
// activity.cjs — what the store owner is running for a task or a merge right now: the acceptance command of an evaluation, the check
// of an integration. The owner runs every one of them as its own child (evaluate.cjs runCommand), and a reader (`belay agents`, `belay
// status`, `belay tasks`, the orchestrator's task_list) is a different process that starts nothing and writes nothing (invariant 6),
// so the owner leaves one small file, <data>/activity.json, written when such a command starts and again when it ends. The file is a
// fact only while the pid it names is alive (invariant 4): a reader that finds that pid gone reads it as nothing, and says so.
//   within({ dir, task_ids, integration_id }, fn): everything `fn` awaits runs its commands under that context (AsyncLocalStorage), so
//     the three places that run commands (an evaluation, an integration's checks, a user-branch merge's checks) each wrap one call.
//   begin(argv, cwd, timeoutMs) -> end(): called by runCommand for a `check` child, with the time that command is allowed; a no-op outside any context, and never throws: a progress marker
//     must not fail a check.
//   evaluating(dir, taskId) -> end(): marks a whole evaluation, its wait for a slot and the time between its commands included; kept apart from `items`, which stay the commands.
//   read(dataDir, now) -> { items: [{ kind, task_ids, integration_id, command, ms, timeout_ms }], evaluations: [{ task_id, ms }], owner_pid, owner_alive, stale } with no file: both [].

const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const FC = require('./failing-check.cjs');

const FILE = 'activity.json';
const STAMP_MS = 2000; // the owner re-stamps the file while a command runs
const FRESH_MS = 10000; // a file not stamped for this long names nothing: a pid alone is not proof (a reused pid after a crash), and a reader takes no process snapshot
const store = new AsyncLocalStorage();
const live = new Map(); // dataDir -> Map(id -> item)
let counter = 0;
let timer = null;
const restamp = () => { for (const dir of live.keys()) flush(dir); if (!live.size && timer) { clearInterval(timer); timer = null; } };

const within = (ctx, fn) => (ctx && ctx.dir ? store.run(ctx, fn) : fn());

function flush(dir) {
  const all = [...(live.get(dir) || new Map()).values()];
  const items = all.filter((i) => i.kind !== 'evaluation'), evaluations = all.filter((i) => i.kind === 'evaluation');
  const file = path.join(dir, FILE);
  try {
    if (!all.length) { live.delete(dir); fs.rmSync(file, { force: true }); return; }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ owner_pid: process.pid, updated_at: Date.now(), items, evaluations }));
    fs.renameSync(tmp, file);
  } catch { /* the marker is a convenience; the check runs without it */ }
}

function begin(argv, cwd, timeoutMs) {
  const ctx = store.getStore();
  if (!ctx) return () => {};
  return mark(ctx.dir, { kind: ctx.integration_id ? 'integration_check' : 'evaluation_check', task_ids: ctx.task_ids || [], integration_id: ctx.integration_id || null, argv: Array.isArray(argv) ? argv.map((a) => String(a).slice(0, 200)).slice(0, 40) : [], cwd: cwd ? String(cwd) : null, since: Date.now(), ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeout_ms: timeoutMs } : {}) });
}
const evaluating = (dir, taskId) => (dir ? mark(dir, { kind: 'evaluation', task_id: taskId, since: Date.now() }) : () => {});

// One entry of the file, until the returned function is called. Never throws.
function mark(dir, item) {
  try {
    const id = `${process.pid}-${++counter}`;
    if (!live.has(dir)) live.set(dir, new Map());
    live.get(dir).set(id, { id, ...item });
    flush(dir);
    if (!timer) { timer = setInterval(restamp, STAMP_MS); if (timer.unref) timer.unref(); }
    return () => { const m = live.get(dir); if (m) { m.delete(id); flush(dir); } };
  } catch { return () => {}; }
}

function read(dataDir, now = Date.now(), alive = require('./lock.cjs').pidAlive) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.join(dataDir, FILE), 'utf8')); } catch { return { items: [], evaluations: [], owner_pid: null, owner_alive: null, stale: false }; }
  const pid = Number.isInteger(doc && doc.owner_pid) ? doc.owner_pid : null;
  const owner_alive = pid == null ? false : !!alive(pid);
  const fresh = Number.isFinite(doc.updated_at) && now - doc.updated_at <= FRESH_MS;
  if (!owner_alive || !fresh) return { items: [], evaluations: [], owner_pid: pid, owner_alive, stale: true }; // a dead owner's file, or one nobody stamps, says nothing is running
  const items = (Array.isArray(doc.items) ? doc.items : []).filter((i) => i && Number.isFinite(i.since)).map((i) => ({ kind: i.kind, task_ids: Array.isArray(i.task_ids) ? i.task_ids : [], integration_id: i.integration_id || null, command: FC.commandLine(i.argv, 100), ms: Math.max(0, now - i.since), since: i.since, timeout_ms: Number.isFinite(i.timeout_ms) && i.timeout_ms > 0 ? i.timeout_ms : null, last_seen_ms: Math.max(0, now - doc.updated_at) }));
  const evaluations = (Array.isArray(doc.evaluations) ? doc.evaluations : []).filter((i) => i && Number.isFinite(i.since)).map((i) => ({ task_id: i.task_id, ms: Math.max(0, now - i.since) }));
  return { items, evaluations, owner_pid: pid, owner_alive, stale: false };
}
// The evaluation of a task that runs or waits for a slot now: { task_id, ms }, or null.
const evaluationFor = (act, taskId) => ((act && act.evaluations) || []).find((i) => i.task_id === taskId) || null;

// The commands running for a task (its evaluation, or the checks of a merge that names it).
const forTask = (act, taskId, integrationIds = []) => (act ? act.items.filter((i) => i.task_ids.includes(taskId) || (i.integration_id && integrationIds.includes(i.integration_id))) : []);

module.exports = { within, begin, evaluating, read, forTask, evaluationFor, FILE, FRESH_MS };
