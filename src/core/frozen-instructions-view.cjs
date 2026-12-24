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

// For `belay status`: what the run's Claude Code agents get, or null for a run with no frozen record. `orchestrator_pass` and
// `workers_pass` (some worker type is pass) are the modes at run start: a pass orchestrator and a pass worker that is no reviewer get no
// copy, Claude Code loads their files.
function summary(dataDir, runId) {
  const f = runId ? readFrozen(dataDir, runId) : null;
  return f ? { parts: f.rec.parts.map((p) => p.name), reason: f.rec.reason || null, absent: !!f.rec.absent, orchestrator_pass: !!f.rec.orchestrator_pass, workers_pass: !!f.rec.workers_pass } : null;
}
function statusLine(s) {
  if (!s) return null;
  const who = s.workers_pass ? 'reviewer and locked agent' : `Claude Code ${s.orchestrator_pass ? 'worker' : 'agent'}`;
  const project = s.absent ? `none in the project folder, so each ${who} uses the CLAUDE.md of its own tree or commit, as before`
    : s.parts.length ? `${s.parts.join(' and ')} from the project folder, frozen at run start, for every ${who}` : `none (${s.reason})`;
  return `instructions: ${project}${s.workers_pass ? '; other workers load their own files' : ''}${s.orchestrator_pass ? '; the orchestrator loads its own files' : ''}`;
}

module.exports = { base, readFrozen, summary, statusLine };
