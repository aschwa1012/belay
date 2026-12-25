'use strict';
// review-scratch.cjs — ADR 0054 amendment 1 (the operator, 2026-10-25): a reviewer's scratch folder, outside every worktree and
// apart from every worker's own directory, at <data>/scratch/<run id>/<reviewer id>/ (the root holds no transcript and no
// store file). A reviewer has Edit and Write so its probes go to disk, not through a Bash heredoc (this host mangles
// backslashes in those); the tree it judges stays read-only by the prompt and by detection (review-tree.cjs).
// The run manager makes the folder at spawn and names it in the first message; the core records its size at the hand-back
// (flagged past 50 MB, never cut); `belay run` deletes the run's folder at close, unless the run lever
// `keep_review_scratch` keeps it, and says in its receipt what it removed. Every path goes through the core's
// scratch-dir.cjs checks, and a delete never acts on a path it checked earlier: removeChecked renames the checked folder
// into <data>/scratch, then removes it only if it still has the identity the check saw. Never throws.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const SD = require('../core/scratch-dir.cjs'); // one layout and one set of link checks, shared with the core's hand-back

const codeOf = (e) => (e && e.code) || String(e);

// Removes `dir`, a folder whose identity `id` a check just took. It is renamed to <data>/scratch/.gone-<dev>-<ino>-<uuid>,
// measured there (the receipt's bytes are of what was moved, never of a path that could be swapped before the remove), and
// removed only if the renamed entry is still a real directory with that identity. Otherwise it is renamed back if it can be,
// and left alone. `{ removed, bytes, files, error? }`.
function removeChecked(dataDir, dir, id, until = 0) {
  const root = SD.rootDir(dataDir);
  if (!root || !id) return { removed: false, bytes: 0, files: 0, error: 'not a real directory under a real scratch folder, so it was left alone' };
  const gone = path.join(root, SD.goneName(id, crypto.randomUUID()));
  const moved = renameRetry(dir, gone, until);
  if (moved !== true) return { removed: false, bytes: 0, files: 0, error: `it could not be moved aside (${moved}), so it was left alone` };
  return removeGone(gone, id, dir);
}

// An open handle (an editor, an indexer, a scanner) makes a rename fail for a moment on Windows: a few short tries, then the
// code. True when it moved. `until` (a time) goes on trying up to then: a reviewer's last command can outlive it by a second or two.
const RENAME_TRIES = 3, RENAME_WAIT_MS = 100, BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
function renameRetry(from, to, until = 0) {
  for (let i = 1; ; i += 1) {
    try { fs.renameSync(from, to); return true; } catch (e) {
      if ((i >= RENAME_TRIES && Date.now() >= until) || !BUSY.has(e && e.code)) return codeOf(e);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
    }
  }
}

// The second half: `gone` is a renamed entry that should have identity `id`. `back` is where it came from (null for a sweep).
function removeGone(gone, id, back) {
  const size = SD.measure(gone) || { bytes: 0, files: 0 };
  if (!SD.sameId(SD.identity(gone), id)) {
    let where = 'left where it was moved, ' + gone.split(path.sep).join('/');
    if (back) { try { fs.renameSync(gone, back); where = 'moved back'; } catch { /* stays aside, named */ } }
    return { removed: false, ...size, error: `it changed between the check and the removal (not the folder that was checked), so it was ${where}` };
  }
  try { fs.rmSync(gone, { recursive: true, force: true }); } catch (e) { return { removed: false, ...size, error: codeOf(e) }; }
  return { removed: !fs.existsSync(gone), ...size };
}

// A `.gone-` entry a crash left between the rename and the remove: removed under the same identity rule, else named.
function sweep(dataDir) {
  const root = SD.rootDir(dataDir);
  if (!root) return [];
  let names = [];
  try { names = fs.readdirSync(root).filter(SD.isGone); } catch { return []; }
  return names.sort().map((n) => ({ entry: n, ...removeGone(path.join(root, n), SD.goneId(n), null) }));
}

// The folder, made for this run (an older leftover under a reused id is removed first, as at a close). Returns its path, or
// null when the scratch root or the run's folder is not a real directory or the folder's place is a link.
function ensure(dataDir, workerId, runId) {
  if (!SD.segment(workerId) || !SD.segment(runId)) return null;
  try {
    const root = SD.scratchRoot(dataDir);
    if (!fs.existsSync(root) && !isLink(root)) fs.mkdirSync(root, { recursive: true });
    if (!SD.rootDir(dataDir)) return null; // a link where the scratch root goes: nothing is made through it
    const own = path.join(root, String(runId));
    if (!fs.existsSync(own) && !isLink(own)) fs.mkdirSync(own);
    if (!SD.runDir(dataDir, runId)) return null;
    const dir = path.join(own, String(workerId));
    if (fs.existsSync(dir) || isLink(dir)) {
      const id0 = SD.identity(dir); // taken BEFORE the check: a swap after it cannot lend its identity
      const checked = SD.scratchDir(dataDir, runId, workerId);
      if (!checked) return null; // a link where the folder goes: left alone, and no folder is named
      if (!removeChecked(dataDir, checked, id0).removed) return null;
    }
    fs.mkdirSync(dir);
    const checked = SD.scratchDir(dataDir, runId, workerId);
    if (!checked) return null; // the run folder was swapped after its check: nothing is removed (the path may now be in another tree), and no folder is named
    return checked;
  } catch { return null; }
}

function isLink(p) { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }

// The first message's line naming the folder.
const firstLine = (dir) => `\n\nYour scratch folder, outside the tree under review: ${dir}. Write probes and scratch files only there, and delete copies of the project when you are done with them.`;

// The line naming the tree a review judges when the reviewer's working directory is another: a reused reviewer, or one spawned
// elsewhere, would otherwise read and run in its own cwd. `review` is the core's assign answer block ({ tree, cwd }).
const flat = (d) => String(d).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const sameDir = (a, b) => flat(a) === flat(b);
// Claude Code resets the shell's directory after a cd outside its working directories, so the reviewer is told commands that
// work from where it is: absolute paths to read, git -C, and a cd that lives inside the one call that needs it.
const HOW_IN = (tree) => `read files by absolute path, run git as \`git -C ${tree} ...\`, and run a test or any other command with the tree as its working directory inside the same call (\`cd ${tree} && <command>\`).`;
const treeLine = (review) => (review && Array.isArray(review.trees) && review.trees.length > 1
  ? `\n\nThis review judges ${review.trees.reduce((n, t) => n + (Array.isArray(t.task_ids) ? t.task_ids.length : 1), 0)} tasks in ${review.trees.length} trees: ${review.trees.map((t) => `${Array.isArray(t.task_ids) && t.task_ids.length > 1 ? 'tasks' : 'task'} ${(Array.isArray(t.task_ids) && t.task_ids.length ? t.task_ids : [t.task_id]).join(', ')} at ${t.tree}`).join('; ')}${review.cwd ? ` (your working directory is ${review.cwd})` : ''}; ${HOW_IN('<tree>')} Judge each task in its own tree.`
  : treeLine1(review));
const treeLine1 = (review) => review && review.tree && review.cwd && !sameDir(review.tree, review.cwd)
  ? `\n\nReview the tree at ${review.tree} (your working directory is ${review.cwd}); ${HOW_IN(review.tree)}` : '';

// Run close: remove every scratch folder this run made, or keep them with the lever, after sweeping `.gone-` leftovers. The
// receipt's `review_scratch` block, or {} when there was nothing. A folder that fails a check is never touched; it is named.
// The run's own (empty) folder is removed when every folder in it went; a non-empty one is never removed. `waitMs`: how long, for all
// folders together, a folder in use is tried again.
const KEEP = '.keep'; // a file in the folder of a run with keep_review_scratch: a later run's start leaves that folder alone
function closeRun(dataDir, runId, levers, { waitMs = 0 } = {}) {
  const until = Date.now() + waitMs;
  const keep = !!(levers && levers.keep_review_scratch === true);
  const swept = sweep(dataDir);
  const rd = SD.runDir(dataDir, runId);
  if (!rd && !swept.length && SD.segment(runId)) {
    const root = SD.rootDir(dataDir);
    let near = null;
    try { near = root ? fs.readdirSync(root).find((n) => n.toLowerCase() === String(runId).toLowerCase() && n !== String(runId)) : null; } catch { near = null; }
    if (near) return { review_scratch: { kept: !!(levers && levers.keep_review_scratch === true), folders: [], removed_folders: 0, removed_bytes: 0, error: `the scratch folder "${near}" differs from the run id "${runId}" only by case, so it was left alone` } };
  }
  let ids = [];
  if (rd) { try { ids = fs.readdirSync(rd).filter((n) => SD.segment(n) && n !== KEEP); } catch { ids = []; } }
  if (rd && (!keep || !ids.length)) dropKeep(rd, !ids.length);
  if (!ids.length && !swept.length) return {};
  const folders = [];
  for (const id of ids.sort()) {
    const id0 = SD.identity(path.join(rd, id)); // taken BEFORE the check, so a swap right after it is caught at the remove
    const dir = SD.scratchDir(dataDir, runId, id);
    if (!dir) { folders.push({ worker_id: id, path: SD.scratchOf(dataDir, runId, id), bytes: 0, files: 0, removed: false, error: 'not a real directory under the scratch folder of the data directory, so it was left alone' }); continue; }
    if (keep) { folders.push({ worker_id: id, path: dir, ...(SD.measure(dir) || { bytes: 0, files: 0 }), removed: false }); continue; }
    folders.push({ worker_id: id, path: dir, ...removeChecked(dataDir, dir, id0, until) });
  }
  if (!keep && folders.every((f) => f.removed)) { try { if (SD.runDir(dataDir, runId)) fs.rmdirSync(rd); } catch { /* not empty, or gone: left */ } }
  const gone = folders.filter((f) => f.removed);
  // The mark is written again: without it the next run would remove what this receipt calls kept.
  const unmarked = keep && ids.length ? mark(dataDir, runId) : null;
  if (unmarked) return { review_scratch: { kept: false, error: `${ids.length} folder(s) are still in ${SD.scratchRoot(dataDir).split(path.sep).join('/')}/${runId}, but they could not be marked as kept (${unmarked}): copy away what you need, since a later run without keep_review_scratch removes them`, folders, removed_folders: 0, removed_bytes: 0 } };
  return { review_scratch: { kept: keep, folders, removed_folders: gone.length, removed_bytes: gone.reduce((n, f) => n + f.bytes, 0), ...(swept.length ? { swept } : {}) } };
}

function dropKeep(rd, empty) { try { fs.rmSync(path.join(rd, KEEP), { force: true }); if (empty) fs.rmdirSync(rd); } catch { /* not empty, or gone: left */ } }

// Writes the mark into the run's folder. Null when it is there, else why it is not.
function mark(dataDir, runId) {
  const rd = SD.runDir(dataDir, runId);
  if (!rd) return 'not a real directory';
  try { fs.writeFileSync(path.join(rd, KEEP), ''); return null; } catch (e) { return codeOf(e); }
}

// The start of a run, before any worker exists: the scratch of runs that have ended goes (a crash left it, or a program had a file in it
// open), and this run's folder is marked when its own is to be kept. `ended` holds the ids of the runs whose end is recorded, `busy` the ids
// of the workers that are not over (a parked reviewer, a process that still answers): a folder of any other run or worker is left.
// `before(n)` is called with the number of runs whose scratch goes, before anything is removed. Returns { removed, bytes, left }.
function startRun(dataDir, runId, levers, { ended = [], busy = [], before = () => {} } = {}) {
  const out = { removed: 0, bytes: 0, left: [] };
  const mine = path.join(SD.scratchRoot(dataDir), String(runId));
  if (levers && levers.keep_review_scratch === true && SD.segment(runId)) {
    try {
      fs.mkdirSync(SD.scratchRoot(dataDir), { recursive: true });
      if (SD.rootDir(dataDir)) { if (!isLink(mine)) fs.mkdirSync(mine, { recursive: true }); mark(dataDir, runId); }
    } catch { /* not marked: this run's own close writes the mark again, or says that it could not */ }
  }
  const over = new Set(ended); over.delete(runId);
  const waits = new Set(busy);
  let names = [];
  try { names = SD.rootDir(dataDir) ? fs.readdirSync(SD.rootDir(dataDir)) : []; } catch { return out; }
  const note = (r, p) => { if (r.removed) { out.removed += 1; out.bytes += r.bytes; } else out.left.push({ path: p, error: r.error }); };
  for (const s of sweep(dataDir)) note(s, SD.scratchRoot(dataDir).split(path.sep).join('/') + '/' + s.entry);
  if (levers && levers.keep_review_scratch === true) return out; // the user keeps scratch: an older belay left no mark on what it kept, so no ended run's folder is judged
  const todo = [];
  for (const name of names.filter((n) => over.has(n))) {
    const rd = SD.runDir(dataDir, name);
    let ids = [];
    try { ids = rd ? fs.readdirSync(rd) : []; } catch { continue; }
    if (rd && !ids.includes(KEEP)) todo.push({ name, rd, ids: ids.filter((x) => SD.segment(x) && !waits.has(x)) });
  }
  const runs = todo.filter((t) => t.ids.length).length;
  if (runs) before(runs);
  for (const { name, rd, ids } of todo) {
    for (const id of ids) {
      const id0 = SD.identity(path.join(rd, id)); // taken BEFORE the check, as at a close
      const dir = SD.scratchDir(dataDir, name, id);
      if (dir) note(removeChecked(dataDir, dir, id0), dir);
    }
    try { if (SD.runDir(dataDir, name)) fs.rmdirSync(rd); } catch { /* not empty: left */ }
  }
  return out;
}

// The text receipt's lines, when the run made scratch folders: the summary, then each folder that should have gone and did not.
function lines(receipt) {
  const s = receipt && receipt.review_scratch;
  if (!s) return [];
  if (s.error) return [`review scratch: ${s.error}`];
  if (s.kept) return [`review scratch: kept ${s.folders.length} folder(s) (keep_review_scratch)`];
  return [`review scratch: removed ${s.removed_folders} folder(s), ${s.removed_bytes} bytes`, ...leftLines(s.folders.filter((f) => !f.removed))];
}
const leftLines = (list) => list.map((f) => `review scratch not removed: ${f.path} (${f.error || 'a file in it is in use'}); the next run in this project tries again`);

module.exports = { ensure, startRun, leftLines, firstLine, treeLine, closeRun, lines, removeChecked, renameRetry, sweep, scratchOf: SD.scratchOf };
