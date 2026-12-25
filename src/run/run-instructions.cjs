'use strict';
// run-instructions.cjs — the project folder's CLAUDE.md and CLAUDE.local.md, as they are on disk when the run starts. `belay run`
// freezes them once, before any worker exists, into the run's data directory (instructions-<run>.json and .md, written once and
// never overwritten, as the anchor is). Every locked Claude Code spawn of the run, and every reviewer, copies that frozen text into its
// own data dir, so an uncommitted file reaches it and no worker can change what another one, or its reviewer, is told. For any other
// pass-mode agent Claude Code loads the files itself, and it gets no copy (coder-tree.cjs, pass-orchestrator.cjs).
// A run with no frozen record (an older store) keeps the per-tree and trusted-commit rules of instructions.cjs.
// Run-start and spawn paths only (invariant 9); the status line reads two small files.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const I = require('./instructions.cjs');

const NAMES = ['CLAUDE.md', 'CLAUDE.local.md'];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const RV = require('../core/frozen-instructions-view.cjs'); // the read side, which `belay status` loads too
const { base, readFrozen, summary, statusLine } = RV;

// One file of the project folder: its bytes, or why it gives none. A symbolic link is refused as in instructions.cjs.
function readPart(projectDir, name) {
  const file = path.join(projectDir, name);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return { skip: `${name} is a symbolic link, so it was not copied` };
    if (!fs.statSync(file).isFile()) return { skip: `${name} is not a regular file` };
    return { name, bytes: fs.readFileSync(file) };
  } catch (e) {
    return e && e.code === 'ENOENT' ? { absent: true } : { skip: `${name} unreadable: ${e && e.code ? e.code : e}` };
  }
}

// Run start. Writes once; an existing record is kept, so a relaunch of the same run id keeps its first freeze. `orchestratorPass`
// and `workersPass` are recorded for the status line only, and follow the latest start: a run carried on can have another surface than
// it began with. Never throws.
function fixRunInstructions({ dataDir, runId, projectDir, orchestratorPass = false, workersPass = false }) {
  try {
    if (!projectDir) return { ok: false };
    if (fs.existsSync(`${base(dataDir, runId)}.json`)) {
      const had = readFrozen(dataDir, runId);
      if (had && (!!had.rec.orchestrator_pass !== orchestratorPass || !!had.rec.workers_pass !== workersPass)) fs.writeFileSync(`${base(dataDir, runId)}.json`, JSON.stringify({ ...had.rec, orchestrator_pass: orchestratorPass, workers_pass: workersPass }));
      return { ok: true };
    }
    const got = NAMES.map((n) => readPart(projectDir, n));
    const parts = got.filter((g) => g.bytes);
    const skipped = got.filter((g) => g.skip).map((g) => g.skip);
    const text = Buffer.concat(parts.flatMap((p, i) => (i ? [Buffer.from('\n\n'), p.bytes] : [p.bytes])));
    const reason = parts.length ? null : (skipped.join('; ') || 'no CLAUDE.md or CLAUDE.local.md in the project folder');
    fs.mkdirSync(dataDir, { recursive: true });
    if (parts.length) fs.writeFileSync(`${base(dataDir, runId)}.md`, text, { flag: 'wx' });
    fs.writeFileSync(`${base(dataDir, runId)}.json`, JSON.stringify({ absent: !parts.length && !skipped.length, parts: parts.map((p) => ({ name: p.name, bytes: p.bytes.length, sha256: sha256(p.bytes) })), reason, sha256: parts.length ? sha256(text) : null, orchestrator_pass: orchestratorPass, workers_pass: workersPass, at: Date.now() }), { flag: 'wx' });
    return { ok: true };
  } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
}

// A spawn: the frozen text into the worker's own data dir (the file every launch passes), or why there is none. null when the
// project folder had neither file (nothing unreadable): the caller keeps the older rules, the tree's or the trusted commit's copy.
function copyFrozen(frozen, dir) {
  const { rec, file } = frozen;
  if (rec.absent) return null;
  fs.rmSync(path.join(dir, I.INSTRUCTIONS_FILE), { force: true });
  const parts = rec.parts;
  if (!parts.length) return { path: null, reason: rec.reason || 'no CLAUDE.md or CLAUDE.local.md in the project folder', parts: [], source: 'run start' };
  let bytes;
  try { bytes = fs.readFileSync(file); } catch { bytes = null; }
  if (!bytes || sha256(bytes) !== rec.sha256) return { path: null, reason: 'the frozen run instructions are missing or changed since run start, so none were copied', parts: [], source: 'run start' };
  return { ...I.writeCopy(bytes, dir), parts, source: 'run start' };
}

// A locked orchestrator's launch: the same frozen text, else its own copy of the project folder's CLAUDE.md as before. A pass one (`pass`)
// is given no copy: Claude Code loads its files itself.
function forOrchestrator({ dataDir, runId, worktree, dir, pass = false }) {
  if (pass) return { path: null, reason: 'worker_surface is pass: Claude Code loads the instruction files itself' };
  const frozen = dataDir && runId ? readFrozen(dataDir, runId) : null;
  return (frozen && copyFrozen(frozen, dir)) || I.snapshotInstructions(worktree, dir);
}

module.exports = { fixRunInstructions, readFrozen, copyFrozen, forOrchestrator, summary, statusLine };
