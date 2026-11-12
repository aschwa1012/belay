'use strict';
// status-context.cjs — what the orchestrator's status tool adds to each worker: the context in use (`context_tokens`, and `context_window` and
// `context_pct` once the worker's own result line has named the window). The figures are the ones `belay agents` shows, read by the same
// function from the same file (src/cli/agents-scan.cjs over the worker's stream.jsonl), so the operator and the orchestrator see one number.
//
// Bounds, because the store keeps every worker row of every run and a status call runs on the adapter's event loop (status.get is held to
// under 100 ms in process; the figures here are read on top of it, so they are bounded far below that):
//   - which workers: this run's, live, parked (paused), stopping or stopped. A stopped worker can be brought back for more work and its last
//     context is what that decision needs; its stream no longer changes, so it is read once and kept. Dead and forgotten ones, and other runs', are not read.
//   - how much of a stream: its last TAIL_BYTES (256 KB, what `belay agents` reads first), never more. A stream with no assistant line of the
//     worker's own in that window carries `context_note` and no figure (not a guess), and that miss is cached like a figure.
//   - how many streams per call: at most MAX_SCANS cold scans, so a call reads at most MAX_SCANS x 256 KB (4 MB, a few milliseconds of
//     reading on a warm disk). The workers left over say `context: "pending"`; the next call reads the next ones. A stream is read again
//     only when its size or modification time changed, so an unchanged one costs a stat.
// After a compaction with no assistant line since, the figure is the one before it: `context_stale: "compaction"` says so. A read: nothing is
// written and no embedding code is loaded. `context_error` names an unreadable stream. The role of a worker is its `agent_type`.

const fs = require('node:fs');

const READ = new Set(['starting', 'running', 'idle', 'stopping', 'paused', 'stopped']);
const TAIL_BYTES = 256 * 1024;
const MAX_SCANS = 16;
const CACHE_MAX = 1024;
const cache = new Map(); // stream path -> { size, mtimeMs, fields }
let cursor = 0; // where the next call starts, so a stream that keeps changing early in the list cannot starve the later ones

function scanFields(S, file) {
  const scan = S.scanTail(file, { maxBytes: TAIL_BYTES });
  if (scan.error) return { fields: { context_error: String(scan.error).slice(0, 40) }, read: 0 };
  const c = S.contextOf(scan);
  const fields = c.context_tokens == null
    ? { context_note: 'no assistant line of its own in the last 256 KB of the stream' }
    : {
      context_tokens: c.context_tokens,
      ...(c.context_window != null ? { context_window: c.context_window, context_pct: c.context_pct } : {}),
      ...(scan.compacted ? { context_stale: 'compaction' } : {}),
    };
  return { fields, read: scan.bytes_read || 0 };
}

function fieldsOf(S, file, spent, maxScans) {
  let st;
  try { st = fs.statSync(file); } catch { st = null; }
  const hit = st && cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.fields;
  if (spent.scans >= maxScans) return { context: 'pending' };
  spent.scans += 1;
  let out;
  try { out = scanFields(S, file); } catch (e) { return { context_error: String((e && e.code) || (e && e.message) || e).slice(0, 40) }; }
  spent.bytes += out.read;
  if (st && !out.fields.context_error) { if (cache.size >= CACHE_MAX) cache.clear(); cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, fields: out.fields }); }
  return out.fields;
}

// `spent` (optional, for a test) is filled with { scans, bytes }: the work this call did.
// `keepCursor` (task_create preview): read the figures without moving the rotation that status relies on to reach every stream.
function add(answer, dataDir, runId = null, { maxScans = MAX_SCANS, spent = { scans: 0, bytes: 0 }, keepCursor = false } = {}) {
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.workers) || !dataDir) return answer;
  const S = require('../cli/agents-scan.cjs');
  const out = answer.workers.slice();
  const todo = [];
  answer.workers.forEach((w, i) => {
    if (!w || typeof w !== 'object' || w.substrate !== 'claude-code' || !READ.has(w.state)) return;
    if (runId != null && w.run_id !== runId) return;
    const file = S.streamPathOf(dataDir, w.id);
    if (file) todo.push({ i, w, file });
  });
  // Start where the last call stopped; each stream read adds its bytes (one window of at most TAIL_BYTES) to spent.
  const start = todo.length ? cursor % todo.length : 0;
  let next = start;
  for (let k = 0; k < todo.length; k++) {
    const t = todo[(start + k) % todo.length];
    const before = spent.scans;
    out[t.i] = { ...t.w, ...fieldsOf(S, t.file, spent, maxScans) };
    if (spent.scans > before) next = (start + k + 1) % todo.length;
  }
  if (!keepCursor) cursor = next;
  return { ...answer, workers: out };
}

const clear = () => { cache.clear(); cursor = 0; };

module.exports = { add, clear, MAX_SCANS, TAIL_BYTES };
