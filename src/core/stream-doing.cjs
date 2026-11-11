'use strict';
// stream-doing.cjs — what a Claude Code worker is doing right now, read from the stream belay recorded for it (<data>/workers/<id>/
// stream.jsonl), never from anything the worker says of itself: its last tool call (name and a short summary of the call's own
// arguments), whether a tool call is still open and since when, whether the turn is over, and the age of the last event (the stream
// file's own modification time). A read of the tail of one file: it writes nothing and starts nothing. The summaries are the worker's
// own words (a command it wrote, a path it named), so a caller that hands them to a model names them data (invariant 8).

const fs = require('node:fs');
const path = require('node:path');

const TAIL_BYTES = 128 * 1024; // one bounded read of the end of the stream; a call or a turn boundary older than this is not looked for
const SUMMARY_MAX = 80;
const CTRL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f]+', 'g');

const clean = (s, max = SUMMARY_MAX) => {
  const t = String(s == null ? '' : s).replace(CTRL, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, Math.ceil((max - 5) / 2))} ... ${t.slice(-Math.floor((max - 5) / 2))}`;
};

// A short summary of one call's arguments: the one value that says what it does.
function summaryOf(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const base = String(name || '').split('__').pop();
  const pick = { Bash: i.command, Read: i.file_path, Edit: i.file_path, Write: i.file_path, MultiEdit: i.file_path, NotebookEdit: i.notebook_path, Glob: i.pattern, Grep: [i.pattern, i.path].filter(Boolean).join(' in '), WebFetch: i.url, WebSearch: i.query, Task: i.description, Agent: i.description }[base];
  if (pick) return clean(pick);
  const first = Object.entries(i).find(([, v]) => typeof v === 'string' && v);
  return first ? clean(`${first[0]}=${first[1]}`) : '';
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    const lines = buf.toString('utf8').split('\n');
    if (n < size) lines.shift(); // a cut first line
    return { lines, whole: n >= size, size };
  } finally { fs.closeSync(fd); }
}

// Walk the lines newest first. -> { last (the newest tool_use of the worker's own, or null), answered (whether a result for it follows), turnOver
// (the newest event of its own is a `result`), seen (any event of its own was read) }.
function walk(lines) {
  const results = new Set();
  let last = null; let turnOver = null; let seen = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const l = lines[i];
    if (!l || !(l.includes('"type":"assistant"') || l.includes('"type":"user"') || l.includes('"type":"result"'))) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (!o || o.parent_tool_use_id) continue;
    if (o.type === 'result') { if (turnOver === null) turnOver = true; seen = true; continue; }
    if (o.type !== 'assistant' && o.type !== 'user') continue;
    if (o.type === 'assistant' && o.message && o.message.model === '<synthetic>') continue;
    if (turnOver === null) turnOver = false;
    seen = true;
    const content = o.message && Array.isArray(o.message.content) ? o.message.content : [];
    for (let k = content.length - 1; k >= 0; k -= 1) {
      const b = content[k];
      if (!b) continue;
      if (o.type === 'user' && b.type === 'tool_result' && b.tool_use_id) results.add(b.tool_use_id);
      else if (o.type === 'assistant' && b.type === 'tool_use' && !last) last = { id: b.id, name: String(b.name || ''), summary: summaryOf(b.name, b.input), at: Date.parse(o.timestamp) };
    }
    if (last && turnOver !== null) break;
  }
  return { last, answered: !!last && results.has(last.id), turnOver: turnOver === true, seen };
}

// read(file, now) -> { exists, last_event_at, last_event_age_ms, turn: 'in_turn' | 'between_turns' | 'unknown', last_tool, open_tool, established_by }
function read(file, now = Date.now(), { bytes = TAIL_BYTES } = {}) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return { exists: false, turn: 'unknown', last_tool: null, open_tool: null, last_event_at: null, last_event_age_ms: null, established_by: e.code === 'ENOENT' ? 'no stream recorded' : `stream unreadable (${e.code || e.message})` }; }
  let tail;
  let w;
  try {
    tail = readTail(file, Math.max(16 * 1024, Math.min(bytes, TAIL_BYTES)));
    w = walk(tail.lines);
  } catch (e) { return { exists: true, turn: 'unknown', last_tool: null, open_tool: null, last_event_at: st.mtimeMs, last_event_age_ms: Math.max(0, Math.round(now - st.mtimeMs)), established_by: `stream unreadable (${e.code || e.message})` }; }
  const age = (t) => (Number.isFinite(t) ? Math.max(0, Math.round(now - t)) : null);
  const tool = w.last ? { name: w.last.name, summary: w.last.summary, at: Number.isFinite(w.last.at) ? w.last.at : null, age_ms: age(w.last.at) } : null;
  const open = tool && !w.answered && !w.turnOver ? { name: tool.name, summary: tool.summary, open_ms: tool.age_ms } : null;
  return {
    exists: true, last_event_at: st.mtimeMs, last_event_age_ms: age(st.mtimeMs),
    turn: !w.seen ? 'unknown' : w.turnOver ? 'between_turns' : 'in_turn',
    last_tool: tool, open_tool: open, tail_bytes: tail.size < bytes ? tail.size : bytes,
    established_by: `the tail of ${path.basename(path.dirname(file))}'s recorded stream (${tail.size} bytes in all); the age is the stream file's modification time`,
  };
}

const dur = (ms) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`; };

// One line for a text view: `Bash npm test (running 2m10s); last event 3s ago` or `between turns; last event 4m ago`.
function line(d) {
  if (!d || !d.exists) return d && d.established_by ? d.established_by : 'no stream';
  const age = d.last_event_age_ms == null ? '' : `last event ${dur(d.last_event_age_ms)} ago`;
  const t = d.open_tool ? `${d.open_tool.name}${d.open_tool.summary ? ` ${d.open_tool.summary}` : ''} open${d.open_tool.open_ms != null ? ` ${dur(d.open_tool.open_ms)}` : ''}`
    : !d.last_tool ? `no tool call in the last ${Math.round((d.tail_bytes || 0) / 1024)} KB of its stream`
    : d.last_tool ? `last tool ${d.last_tool.name}${d.last_tool.summary ? ` ${d.last_tool.summary}` : ''}${d.last_tool.age_ms != null ? ` ${dur(d.last_tool.age_ms)} ago` : ''}` : '';
  return `${d.turn === 'between_turns' ? 'between turns' : d.turn === 'in_turn' ? 'in a turn' : 'turn state unknown'}; ${t}; ${age}`.replace(/; $/, '');
}

module.exports = { read, line, summaryOf, dur };
