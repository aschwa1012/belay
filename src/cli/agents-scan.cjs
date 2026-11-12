'use strict';
// agents-scan.cjs — the bounded read of the tail of an agent's own stream and the context figures taken from it: the one source of
// `belay agents` and of the orchestrator's status tool, so the operator and the orchestrator see the same number. Read only.
// (Moved out of cmd-agents.cjs; the text of the rules is unchanged.)

const fs = require('node:fs');
const D = require('./agents-derive.cjs');

const nn = (x) => (x === undefined ? null : x);
const TAIL_BYTES = 256 * 1024; // the first window; widened by 4x only while no assistant line of the agent's own is in it
const TAIL_MAX_BYTES = 8 * 1024 * 1024;

// ---- the stream tail -----------------------------------------------------------------------------

function readWindow(file, size, n) {
  const buf = Buffer.alloc(n);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, n, size - n); } finally { fs.closeSync(fd); }
  return buf;
}

// The last usable assistant line and the last result line, found by walking the tail backwards. The
// window starts at TAIL_BYTES and grows fourfold, never past TAIL_MAX_BYTES, only while no assistant
// line is in it and the file has more behind it; its first line is dropped when it is cut mid-line.
// Once the last assistant line is found the window stops growing: a result line behind it is not
// looked for (a live orchestrator is one long turn whose only result line is at the very end, so the
// window is reported unknown rather than read for). The same walk also finds the agent's latest own line whose
// usage.cache_creation split is non-zero (`split`, the prompt-cache lifetime, agents-derive.cjs) and the
// last event of its own (`tail_event`, for the display state). A subagent's lines (`parent_tool_use_id` set) and
// a synthetic message are not the agent's own context. `result_ts_ms` is the timestamp of the nearest
// line before the result that carries one: a result line has no timestamp of its own, so this is a
// lower bound on when the turn ended, and says so. A read error other than a missing file is returned
// as `error`, never thrown: one unreadable stream must not fail the table.
// A system line of subtype compact_boundary, parsed: the same words in a tool result or a message (a worker reading the source of belay) are not one.
function isCompaction(line) {
  try { const o = JSON.parse(line); return !!o && o.type === 'system' && o.subtype === 'compact_boundary'; } catch { return false; }
}

function scanTail(file, { maxBytes = TAIL_MAX_BYTES } = {}) {
  const blank = { exists: false, bytes: null, bytes_read: 0, assistant: null, first_assistant: null, split: null, tail_event: null, mtime_ms: null, result: null, result_ts_ms: null, error: null };
  let size, mtime = null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { ...blank, exists: true, error: 'not a regular file' };
    size = st.size;
    mtime = st.mtimeMs;
  } catch (e) {
    if (e.code === 'ENOENT') return blank;
    return { ...blank, error: e.code || e.message };
  }
  let want = TAIL_BYTES;
  for (;;) {
    const n = Math.min(size, want, maxBytes);
    let lines = [];
    try { lines = n ? readWindow(file, size, n).toString('utf8').split('\n') : []; } catch (e) {
      return { ...blank, exists: true, bytes: size, error: e.code || e.message };
    }
    if (n < size) lines.shift();
    // `first` is the earliest line of the same API message as `assistant` (one message spans several
    // lines, one per content block); `sameDone` is set at the first own line of another message.
    let compacted = false, assistant = null, result = null, resultAt = -1, split = null, first = null, sameDone = false;
    for (let i = lines.length - 1; i >= 0 && !(assistant && result && split && sameDone); i -= 1) {
      const l = lines[i];
      const hasA = l.includes('"type":"assistant"');
      const isA = hasA && (!assistant || !sameDone || (!split && l.includes('"ephemeral_')));
      const isR = !result && l.includes('"type":"result"');
      if (!assistant && !compacted && l.includes('compact_boundary') && isCompaction(l)) compacted = true; // a compaction after the last assistant line: its figure is the one before it
      if (!isA && !isR) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (isR && o.type === 'result') { result = o; resultAt = i; }
      else if (isA && o.type === 'assistant' && !o.parent_tool_use_id && o.message && o.message.usage && o.message.model !== '<synthetic>') {
        if (!assistant) { assistant = o; first = o; sameDone = !o.message.id; }
        else if (!sameDone) { if (o.message.id === assistant.message.id) first = o; else sameDone = true; }
        const sp = split ? null : D.splitOf(o);
        if (sp) split = { ...sp, line: o };
      }
    }
    if (assistant || n >= size || n >= maxBytes) {
      let ts = null;
      for (let i = resultAt - 1; resultAt >= 0 && i >= 0 && ts === null; i -= 1) {
        const m = /"timestamp":"([^"]+)"/.exec(lines[i]);
        if (m && Number.isFinite(Date.parse(m[1]))) ts = Date.parse(m[1]);
      }
      return { exists: true, bytes: size, bytes_read: n, compacted, assistant, first_assistant: first, split, tail_event: D.tailEvent(lines), mtime_ms: mtime, result, result_ts_ms: ts, error: null };
    }
    want *= 4;
  }
}

// context fields from a scan. The window comes from the modelUsage entry of the model the last
// assistant message ran on; with no such entry it is taken only when the result names exactly one model.
function contextOf(scan) {
  const out = { model_seen: null, context_tokens: null, context_window: null, context_pct: null };
  if (scan.assistant) {
    const u = scan.assistant.message.usage;
    out.model_seen = nn(scan.assistant.message.model);
    out.context_tokens = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
  }
  const mu = scan.result && scan.result.modelUsage && typeof scan.result.modelUsage === 'object' ? scan.result.modelUsage : null;
  if (mu) {
    const keys = Object.keys(mu);
    const key = out.model_seen && mu[out.model_seen] ? out.model_seen : (keys.length === 1 ? keys[0] : null);
    const w = key ? Number(mu[key].contextWindow) : NaN;
    if (Number.isFinite(w) && w > 0) out.context_window = w;
    if (!out.model_seen && key) out.model_seen = key;
  }
  if (out.context_tokens != null && out.context_window != null) out.context_pct = Math.round((out.context_tokens / out.context_window) * 1000) / 10;
  return out;
}

// A worker's stream is a fact of the data dir layout (api.md §1), as `belay logs` reads it. An id that
// could leave the workers directory is never turned into a path.
function streamPathOf(dataDir, id) {
  const sid = String(id);
  return /[\\/]/.test(sid) || sid === '..' || sid === '.' ? null : `${dataDir}/workers/${sid}/stream.jsonl`;
}

module.exports = { streamPathOf, scanTail, contextOf, readWindow, TAIL_BYTES, TAIL_MAX_BYTES };
