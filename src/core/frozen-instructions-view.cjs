'use strict';
// frozen-instructions-view.cjs — the read side of the project instructions `belay run` freezes at run start (written by
// src/run/run-instructions.cjs): where the record lives, how to read it, and the one status line about it. No run or embedder
// import, so `belay status` may load it; it reads one small file and writes nothing.

const fs = require('node:fs');
const path = require('node:path');

const base = (dataDir, runId) => path.join(dataDir, `instructions-${String(runId).replace(/[^\w.-]/g, '_')}`);

function readFrozen(dataDir, runId) {
  try {
    const rec = JSON.parse(fs.readFileSync(`${base(dataDir, runId)}.json`, 'utf8'));
    return rec && Array.isArray(rec.parts) ? { rec, file: `${base(dataDir, runId)}.md` } : null;
  } catch { return null; }
}

// The user's global instruction file as frozen at run start: { rec, file } (rec.path is the live file it was copied from; rec.reason
// says why nothing was copied), or null when the run froze none.
function readGlobal(dataDir, runId) {
  try {
    const rec = JSON.parse(fs.readFileSync(`${base(dataDir, runId)}-global.json`, 'utf8'));
    return rec && typeof rec === 'object' ? { rec, file: `${base(dataDir, runId)}-global.md` } : null;
  } catch { return null; }
}

// For `belay status`: what the run's Claude Code agents get, or null for a run with no frozen record. `orchestrator_pass` is the
// orchestrator's mode at run start: a pass one gets no copy, Claude Code loads its files.
function summary(dataDir, runId) {
  const f = runId ? readFrozen(dataDir, runId) : null;
  const g = f ? readGlobal(dataDir, runId) : null;
  return f ? { parts: f.rec.parts.map((p) => p.name), reason: f.rec.reason || null, absent: !!f.rec.absent, orchestrator_pass: !!f.rec.orchestrator_pass, global: g && g.rec.sha256 ? g.rec.path : null } : null;
}
function statusLine(s) {
  if (!s) return null;
  const who = s.orchestrator_pass ? 'worker' : 'agent';
  const project = s.absent ? `none in the project folder, so each Claude Code ${who} uses the CLAUDE.md of its own tree or commit, as before`
    : s.parts.length ? `${s.parts.join(' and ')} from the project folder, frozen at run start, for every Claude Code ${who}` : `none (${s.reason})`;
  return `instructions: ${project}${s.global ? `; the global file ${s.global} is also frozen, for a worker whose worker_surface is pass` : ''}${s.orchestrator_pass ? '; the orchestrator loads its own files' : ''}`;
}

module.exports = { base, readFrozen, readGlobal, summary, statusLine };
