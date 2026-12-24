'use strict';
// researcher-watch.cjs: files that changed while a pass-mode researcher ran commands. It has no edit tools, but a command can write anything, and it works in a
// folder others may use. So the folder is compared before its first turn and at each turn's end, and a file counts only when its last write falls while one of
// the researcher's commands ran (a background command counts as running until it ends). In the worktree of the researcher's own task every change counts.
// Left out: belay's own files, a head that an integration of belay's moved, and a folder another worker that can edit was at work in. What remains is one
// `researcher_changed` event per change, written before the turn's row; it says that files changed, never who changed them. It wakes nobody
// (src/core/researcher-changes.cjs says where it is read) and it never fails a turn.

const fs = require('node:fs');
const path = require('node:path');
const RT = require('../core/review-tree.cjs');
const { safeGit } = require('../core/git-safe.cjs');
const { KIND, PATHS_MAX } = require('../core/researcher-changes.cjs');

const SHELL = ['Bash', 'PowerShell', 'Monitor'];
const ENTRIES_MAX = 5000; // a test's coverage folder can be thousands of files
const GIT_MS = 15000;
const SLACK_MS = 50; // between a write and the stream event that dates the command

const norm = (p) => { const x = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? x.toLowerCase() : x; };
const same = (a, b) => !!a && !!b && norm(a) === norm(b);
const has = (w, tools) => tools.some((t) => !(w.deniedTools || []).includes(t) && (!Array.isArray(w.passTools) || w.passTools.includes(t)));
const watches = (w) => w.agentType === 'researcher' && w.substrate === 'claude-code' && w.surfaceMode === 'pass' && has(w, SHELL);
const looksOnly = (w) => watches(w) && !has(w, ['Edit', 'Write', 'NotebookEdit']); // the user has not given it an edit tool back

async function take(folder) {
  const top = await safeGit(['rev-parse', '--show-toplevel'], folder, GIT_MS);
  const root = top.executable && top.exit_code === 0 ? top.stdout.trim() : null; // git status names paths from here, whatever folder it is asked in
  if (!root) return { error: 'not a git repository' };
  return { root, ...(await RT.snapshot(root, { deadline: { at: Date.now() + GIT_MS, now: Date.now }, entries_max: ENTRIES_MAX })) };
}

// Before a launch, and when a live worker is given another task: the first snapshot of the folder it works in. Not awaited: it is done long before a first command.
function begin(w, ctx) {
  if (!watches(w)) { w.watch = null; return; }
  const r = w.watch || (w.watch = { folder: null, base: null, spans: [], open: 0, from: 0, bgFrom: null });
  const folder = require('./home.cjs').gitDirOf(w);
  (ctx.researchers || (ctx.researchers = new Set())).add(w);
  if (r.folder === folder) return;
  r.folder = folder;
  r.base = folder ? take(folder).then((s) => { r.root = s.root; return s; }).catch((e) => ({ error: String(e && e.message) })) : null;
  if (r.base) w.basePromise = Promise.all([w.basePromise, r.base]); // the run's end waits for it, so no git child is left in the folder
}

const close = (r, at) => { if (r.open) r.spans.push([r.from, at]); r.open = 0; };
const closeBg = (r, at) => { if (r.bgFrom !== null) r.spans.push([r.bgFrom, at]); r.bgFrom = null; };

// The process has ended (exit.cjs): so have its commands, however the stream left them. Output that is parsed later opens none again (`settled`, below).
function ended(w) { close(w.watch, w.exitedAt); closeBg(w.watch, w.exitedAt); }

// One stream event, after background.cjs has taken it: when commands ran.
function note(w, e) {
  const r = w.watch;
  if (!r || w.settled) return;
  if (e.kind === 'tool_use' && SHELL.includes(e.tool)) { if (!r.open) r.from = e.at; r.open += 1; }
  else if (e.kind === 'tool_result' && SHELL.includes(e.tool) && r.open) { if (r.open === 1) close(r, e.at); else r.open -= 1; }
  else if (e.kind === 'turn_end' || e.kind === 'turn_failed') close(r, e.at);
  else if (e.kind === 'ready' || e.kind === 'bg_task') {
    if (e.kind === 'ready') close(r, e.at); // a new process: the old one's calls are over
    const on = require('./background.cjs').runningTasks(w).length > 0;
    if (on && r.bgFrom === null) r.bgFrom = e.at;
    if (!on) closeBg(r, e.at);
  }
}

const ranAt = (r, t) => [...r.spans, ...(r.open ? [[r.from, Infinity]] : []), ...(r.bgFrom !== null ? [[r.bgFrom, Infinity]] : [])].some(([a, b]) => t >= a - SLACK_MS && t <= b + SLACK_MS);

// When a path was last written; for one that is gone, when its nearest folder that is left changed.
function writtenAt(root, rel) {
  for (let p = path.join(root, rel); ; p = path.dirname(p)) {
    try { return fs.lstatSync(p).mtimeMs; } catch { if (same(p, root) || path.dirname(p) === p) return 0; }
  }
}

async function changedPaths(before, now, ctx) {
  const out = new Set([...Object.keys(before.entries), ...Object.keys(now.entries)].filter((p) => before.entries[p] !== now.entries[p]));
  if (before.head && now.head && before.head !== now.head) {
    const rows = ((await ctx.core.integration.list({})) || {}).integrations || [];
    if (!rows.some((i) => i.head_sha === now.head)) { // else belay's own merge moved the branch that is checked out here
      const d = await safeGit(['diff', '--name-only', '-z', '--no-renames', before.head, now.head, '--'], now.root, GIT_MS, { tail: 1024 * 1024 });
      if (d.executable && d.exit_code === 0) for (const p of d.stdout.split('\0')) if (p) out.add(p);
    }
  }
  const data = `${norm(path.relative(now.root, ctx.dataDir))}/`;
  return [...out].filter((p) => !norm(p).startsWith('.belay/') && !`${norm(p)}/`.startsWith(data)).sort();
}

// Another worker that can edit was at work in this folder since `from`: its writes cannot be told from the researcher's.
async function shared(w, folders, tasks, ctx, from) {
  const here = (p) => folders.some((f) => same(p, f));
  const workers = (((await ctx.core.worker.list({})) || {}).workers || []).filter((x) => x.id !== w.id && !require('./job-prefixes.cjs').isJobId(String(x.id)));
  const readers = new Set(workers.filter((x) => x.agent_type === 'researcher').map((x) => x.id));
  if (workers.some((x) => !readers.has(x.id) && here(x.worktree) && ((x.mid_turn === 1 && x.pid_alive !== false) || Number(x.last_event_at) >= from || Number(x.started_at) >= from))) return true;
  return tasks.some((t) => {
    const l = t.lease || t.last_lease;
    return t.worktree && here(t.worktree.path) && l && l.holder_role === 'worker' && l.holder !== w.id && !readers.has(l.holder) && (l.released_at == null || Number(l.released_at) >= from);
  });
}

// At a turn's end, before its row is written.
async function turnEnd(w, ctx) {
  const r = w.watch;
  if (!r || !r.base || (ctx.shutdownFlags && ctx.shutdownFlags.closed)) return;
  try {
    const folder = r.folder, before = await r.base, now = await take(folder);
    if (r.folder !== folder || !now.entries) return; // given another tree meanwhile, or unreadable: the next turn's end compares with the old snapshot
    r.base = Promise.resolve(now);
    if (!before.entries) return;
    let paths = await changedPaths(before, now, ctx);
    if (paths.length) {
      const tasks = ((await ctx.core.task.list({})) || {}).tasks || [];
      const mine = tasks.find((t) => t.id === w.taskId), own = !!(mine && mine.worktree && !mine.worktree.inherited_from && same(mine.worktree.path, now.root));
      const at = new Map(paths.map((p) => [p, writtenAt(now.root, p)]));
      if (!own) paths = paths.filter((p) => ranAt(r, at.get(p)));
      if (paths.length && !(await shared(w, [folder, now.root], tasks, ctx, before.at))) {
        const told = ctx.researcherTold || (ctx.researcherTold = new Map()); // one event per change, not one per researcher that was in the folder
        const key = (p) => `${norm(now.root)}|${p}`, sig = (p) => (fs.existsSync(path.join(now.root, p)) ? at.get(p) : 'gone'); // the write, not git's status code: an add or a commit of the same content is no new change
        paths = paths.filter((p) => told.get(key(p)) !== sig(p));
        for (const p of paths) told.set(key(p), sig(p));
        if (paths.length) {
          const all = [w, ...[...ctx.researchers].filter((x) => x !== w && x.watch && !own && same(x.watch.root, now.root) && paths.some((p) => ranAt(x.watch, at.get(p))))];
          await ctx.core.memory.recordEvent({ kind: KIND, worker_id: w.id, ...(w.taskId ? { task_id: w.taskId } : {}), message: JSON.stringify({ turn: w.turns, folder: now.root, own, count: paths.length, paths: paths.slice(0, PATHS_MAX), workers: all.map((x) => x.id), tasks: all.map((x) => x.taskId).filter(Boolean) }) });
        }
      }
    }
    r.spans = r.spans.filter(([, to]) => to + SLACK_MS >= now.at); // an earlier command's writes are in this comparison
  } catch (e) {
    w.lastError = { where: 'researcher-watch', code: e && e.code, message: e && e.message };
  }
}

module.exports = { looksOnly, begin, ended, note, turnEnd };
