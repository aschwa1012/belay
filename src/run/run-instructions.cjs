'use strict';
// run-instructions.cjs — the project folder's CLAUDE.md and CLAUDE.local.md, as they are on disk when the run starts. `belay run`
// freezes them once, before any worker exists, into the run's data directory (instructions-<run>.json and .md, written once and
// never overwritten, as the anchor is). Every Claude Code spawn of the run, a reviewer included, copies that frozen text into its
// own data dir, so an uncommitted file reaches every worker and no worker can change what another one, or its reviewer, is told.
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
// is recorded for the status line only. Never throws.
function fixRunInstructions({ dataDir, runId, projectDir, orchestratorPass = false }) {
  try {
    if (!projectDir || fs.existsSync(`${base(dataDir, runId)}.json`)) return { ok: !!projectDir };
    const got = NAMES.map((n) => readPart(projectDir, n));
    const parts = got.filter((g) => g.bytes);
    const skipped = got.filter((g) => g.skip).map((g) => g.skip);
    const text = Buffer.concat(parts.flatMap((p, i) => (i ? [Buffer.from('\n\n'), p.bytes] : [p.bytes])));
    const reason = parts.length ? null : (skipped.join('; ') || 'no CLAUDE.md or CLAUDE.local.md in the project folder');
    fs.mkdirSync(dataDir, { recursive: true });
    if (parts.length) fs.writeFileSync(`${base(dataDir, runId)}.md`, text, { flag: 'wx' });
    fs.writeFileSync(`${base(dataDir, runId)}.json`, JSON.stringify({ absent: !parts.length && !skipped.length, parts: parts.map((p) => ({ name: p.name, bytes: p.bytes.length, sha256: sha256(p.bytes) })), reason, sha256: parts.length ? sha256(text) : null, orchestrator_pass: orchestratorPass, at: Date.now() }), { flag: 'wx' });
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

// Run start: the user's global instruction file (`globalFile`, worker-surface.cjs) copied beside the project's. Written once, as the
// project record is. A missing, non-regular or unreadable file is recorded with its reason and the run goes on; the symbolic link
// a dotfile setup uses is followed, since it is the user's own file and Claude Code reads it too. Never throws.
function fixGlobalInstructions({ dataDir, runId, file }) {
  try {
    const rec = `${base(dataDir, runId)}-global.json`;
    if (!file || fs.existsSync(rec)) return { ok: !!file };
    let bytes = null; let reason = null;
    try {
      if (!fs.statSync(file).isFile()) reason = 'the global instruction file is not a regular file';
      else bytes = fs.readFileSync(file);
    } catch (e) { reason = e && e.code === 'ENOENT' ? 'no global instruction file' : `the global instruction file is unreadable: ${e && e.code ? e.code : e}`; }
    fs.mkdirSync(dataDir, { recursive: true });
    if (bytes) fs.writeFileSync(`${base(dataDir, runId)}-global.md`, bytes, { flag: 'wx' });
    fs.writeFileSync(rec, JSON.stringify({ path: file, bytes: bytes ? bytes.length : 0, sha256: bytes ? sha256(bytes) : null, reason, at: Date.now() }), { flag: 'wx' });
    return { ok: true };
  } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
}

// A spawn: the instructions result `inst` (the project's text, or its reason for none) with the frozen global file after it, when
// `surface` is "pass" and the run froze one that still matches its record. Any other agent, and any run without one, gets `inst`
// back untouched. The combined text is the one file the launch passes, so an adoption keeps it.
function withGlobal(inst, { dataDir, runId, dir, surface }) {
  if (surface !== 'pass' || !dataDir || !runId) return inst;
  const g = RV.readGlobal(dataDir, runId);
  if (!g || !g.rec.sha256) return inst;
  let bytes;
  try { bytes = fs.readFileSync(g.file); } catch { bytes = null; }
  if (!bytes || sha256(bytes) !== g.rec.sha256) return { ...inst, global: { path: null, reason: 'the frozen global instructions are missing or changed since run start, so none were added' } };
  const project = inst && inst.path ? fs.readFileSync(inst.path) : null;
  const copy = I.writeCopy(project ? Buffer.concat([project, Buffer.from('\n\n'), bytes]) : bytes, dir);
  return { ...inst, ...copy, global: { path: g.rec.path, bytes: bytes.length, sha256: g.rec.sha256 } };
}

// A locked orchestrator's launch: the same frozen text, else its own copy of the project folder's CLAUDE.md as before. A pass one (`pass`)
// is given no copy: Claude Code loads its files itself.
function forOrchestrator({ dataDir, runId, worktree, dir, pass = false }) {
  if (pass) return { path: null, reason: 'worker_surface is pass: Claude Code loads the instruction files itself' };
  const frozen = dataDir && runId ? readFrozen(dataDir, runId) : null;
  return (frozen && copyFrozen(frozen, dir)) || I.snapshotInstructions(worktree, dir);
}

module.exports = { fixRunInstructions, fixGlobalInstructions, withGlobal, readFrozen, copyFrozen, forOrchestrator, summary, statusLine };
