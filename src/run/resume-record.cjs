'use strict';
// What the interactive launch check knows about a /resume (read only, nothing here writes).
//
// After a successful /resume Claude Code moves to the chosen conversation's own session file: the spawned id's file is never
// written, and the debug log says where it went. Measured on 2.1.321 (two real logs), two whole lines two lines apart:
//   <ISO>Z [DEBUG] Cleared all session hooks for session <the spawned id>
//   <ISO>Z [DEBUG] FileHistory: No need to copy file history for resuming with same session id: <the resumed id>
// The debug log also carries text the model and belay's wakes write (a logged shell command, a wake prompt), so a line that merely
// contains the phrase is not evidence. movedTo() takes only the pair, as whole lines; the gate then switches only while the spawned
// file holds no prompt (a model can act only after a prompt, and a prompt writes that file), and at close keeps the record
// only when the resumed file exists with a row newer than the launch (otherwise the record says why). What stays forgeable: another
// process writing both lines before the user's first prompt; the result is a wrong record and a session check skipped for a session
// that never prompted.

const fs = require('node:fs');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TS = '\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z';
const RE_CLEARED = new RegExp(`^${TS} \\[DEBUG\\] Cleared all session hooks for session (${UUID})\\r?$`, 'i');
const RE_MOVED = new RegExp(`^${TS} \\[DEBUG\\] FileHistory: No need to copy file history for resuming with same session id: (${UUID})\\r?$`, 'i');
const TAIL_BYTES = 2 * 1024 * 1024; // enough for the last rows of even a long conversation (the rows are per turn; one turn is far under this)
const TAIL_MAX = 8 * 1024 * 1024; // widened once when a fact is not in the first tail; never more than this is read

// The id the spawned session moved to, from the debug log text, or null. The last pair wins.
function movedTo(text, spawnedId) {
  const t = String(text || '');
  if (!t.includes('resuming with same session id')) return null;
  const me = String(spawnedId).toLowerCase();
  const lines = t.split('\n');
  let id = null;
  for (let i = 0; i < lines.length; i++) {
    const m = RE_MOVED.exec(lines[i]);
    if (!m || m[1].toLowerCase() === me) continue;
    for (let j = Math.max(0, i - 4); j < i; j++) {
      const c = RE_CLEARED.exec(lines[j]);
      if (c && c[1].toLowerCase() === me) { id = m[1].toLowerCase(); break; }
    }
  }
  return id;
}

// The last `n` bytes of a file as text, and whether that is the whole file. Reads at most n bytes.
function readTail(p, n) {
  const fd = fs.openSync(p, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(n, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { text: buf.toString('utf8'), complete: len === size };
  } finally { fs.closeSync(fd); }
}

// The last permission mode, assistant model and effort, entry version and newest timestamp of a (tail of a) session file.
// Damaged lines are skipped, and the first line of a tail that starts mid-file is dropped.
function factsOf(text, partial) {
  const lines = String(text).split('\n');
  if (partial) lines.shift();
  const f = { permission_mode: null, model: null, effort: null, version: null, newest: null };
  for (let i = lines.length - 1; i >= 0; i--) {
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (!f.permission_mode && e.type === 'permission-mode' && e.permissionMode) f.permission_mode = e.permissionMode;
    if (e.type === 'assistant') {
      const m = e.message && e.message.model;
      if (!f.model && typeof m === 'string' && !m.startsWith('<')) f.model = m;
      if (!f.effort && e.effort) f.effort = e.effort;
    }
    if (!f.version && typeof e.version === 'string') f.version = e.version;
    const ts = Date.parse(e.timestamp);
    if (Number.isFinite(ts) && (f.newest === null || ts > f.newest)) f.newest = ts;
  }
  return f;
}

// The record of the resumed conversation: { session_id, session_file, found, fresh, ...facts }. `fresh`: a row newer than the launch.
function record({ id, file, spawnedAt, tail = readTail }) {
  const base = { session_id: id, session_file: file, found: false, fresh: false };
  if (!file) return base;
  let r = tail(file, TAIL_BYTES);
  if (!r) return base;
  let f = factsOf(r.text, !r.complete);
  if (!r.complete && !(f.permission_mode && f.model && f.version)) { r = tail(file, TAIL_MAX) || r; f = factsOf(r.text, !r.complete); }
  const { newest, ...facts } = f;
  return { ...base, found: true, fresh: typeof spawnedAt !== 'number' || (newest !== null && newest >= spawnedAt), ...facts };
}

module.exports = { movedTo, record, readTail, factsOf, TAIL_BYTES, TAIL_MAX };
