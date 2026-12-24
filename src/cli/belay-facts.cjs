'use strict';
// belay-facts.cjs — the operator's view of what belay itself is doing and why tasks wait (ADR 0036's agents view, `belay status`, `belay
// tasks`). A thin caller of src/run/row-facts.cjs over the CLI's core: every read is a core read inside the command's one batch, nothing is
// written or started, and a read that fails gives null so the command prints what it had. The panel and the band read the `belay` field of
// `belay agents --json` (and of `belay panel-read`'s agents part): { line, idle, steps: [{ kind, text, task_id?, ms }], established_by }.

const SD = require('../core/stream-doing.cjs');

const viaPath = (core, dotted, args) => {
  const fn = dotted.split('.').reduce((o, k) => (o == null ? o : o[k]), core);
  if (typeof fn !== 'function') throw Object.assign(new Error(`the core exposes no method ${dotted}`), { code: 'E_INTERNAL' });
  return fn(args);
};

async function factsOf(core, run, dataDir, now = Date.now()) {
  if (!run || !run.id) return null;
  try { return await require('../run/row-facts.cjs').facts({ call: (m, a) => viaPath(core, m, a), runId: run.id, run, dataDir, runAlive: !!run.alive, now }); } catch { return null; }
}

const BASIS = 'the run\'s policy-step claims (a claim whose claimant pid is alive), integration rows in state merging (owner pid alive), released hand-backs with no result yet, and the store owner\'s activity file while its pid is alive';

// The JSON field: null when the facts could not be read (the panel shows nothing rather than "idle").
const jsonOf = (f, run) => {
  if (!f) return null;
  const ended = run && run.ended_at != null;
  return { line: ended ? null : f.belay.line, idle: ended ? true : f.belay.idle, steps: ended ? [] : f.belay.steps, owner_activity_pid: f.act.owner_pid || null, established_by: BASIS };
};

// The text line: only when belay has something in flight or waits on a gate; an idle belay adds no line (the JSON field says idle: true).
const textOf = (b) => (b && b.line ? `belay  ${b.line}` : null);

// What a worker is doing, for the agents row: read-only, from its recorded stream; Codex streams are not Claude Code's and are not read.
// The read is one bounded tail per worker, and the workers share a total (TOTAL_BYTES): `bytes` is the share of one.
const TOTAL_BYTES = 1024 * 1024;
const bytesFor = (workers) => Math.max(16 * 1024, Math.min(128 * 1024, Math.floor(TOTAL_BYTES / Math.max(1, (workers || []).length))));
function doingOf(w, streamPath, now, bytes) {
  const mark = w.silent_since != null && w.state === 'running' ? { silent_since: w.silent_since, silent_kind: w.silent_kind || null } : {}; // the run manager's mark of a worker that owes a reply and is silent
  if (!streamPath || w.substrate !== 'claude-code' || ['stopped', 'dead', 'forgotten'].includes(w.state)) return mark;
  return { ...mark, doing: SD.read(streamPath, now, bytes ? { bytes } : undefined) };
}
// The lines under a worker's row: who stopped it, when it went silent, what it is doing.
const doingLines = (a, now = Date.now()) => [
  ...(a.stopped_by ? [`  stopped by: ${a.stopped_by}`] : []),
  ...(a.silent_since != null ? [`  silent since ${SD.dur(Math.max(0, now - Number(a.silent_since)))} ago (last event ${a.silent_kind || 'unknown'}): a model reply is owed and no event has come`] : []),
  ...(a.doing && a.doing.exists ? [`  doing: ${SD.line(a.doing)}`] : []),
];
// A run paused by someone: the line `belay agents` shows (status prints its own).
const pausedLine = (rc) => (rc.paused_at_ms != null && rc.ended_at_ms == null ? `run paused ${SD.dur(Math.max(0, Date.now() - Number(rc.paused_at_ms)))} ago by ${rc.paused_by || 'unknown'}` : null);

// `belay status`: a worker that was stopped says by whom, a worker that is silent says since when.
const statusWorkerLines = (workers, now = Date.now()) => (workers || []).flatMap((w) => [
  ...(w.stopped_by ? [`worker ${w.id}: stopped by ${w.stopped_by}`] : []),
  ...(w.hooks_off ? [`worker ${w.id}: hooks are off (${w.hooks_off}), so belay's guards are off too`] : []),
  ...(w.silent_since != null ? [`worker ${w.id}: silent since ${SD.dur(Math.max(0, now - Number(w.silent_since)))} ago (last event ${w.silent_kind || 'unknown'}): a model reply is owed and no event has come`] : []),
]);

module.exports = { statusWorkerLines, factsOf, jsonOf, textOf, doingOf, doingLines, pausedLine, viaPath, bytesFor };
