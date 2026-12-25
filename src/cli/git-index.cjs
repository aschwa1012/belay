'use strict';
// git-index.cjs — whether git already holds files of a folder in its index, read from the index file itself (a read command starts no
// process). An ignore rule does nothing for such files: the next commit takes them. The answer is `yes` or `no` only when the whole list was
// read; an index this does not read (split, SHA-256, too large, cut short) is `unknown`, never `no`. Formats 2, 3 and 4.

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 128 * 1024 * 1024;
const HASH = 20;

// Every path in an index, as buffers with forward slashes; null when it is not one this reads.
function pathsOf(buf) {
  if (buf.length < 12 + HASH || buf.toString('latin1', 0, 4) !== 'DIRC') return null;
  const version = buf.readUInt32BE(4), count = buf.readUInt32BE(8), end = buf.length - HASH;
  if (version < 2 || version > 4) return null;
  const out = [];
  let at = 12, prev = Buffer.alloc(0);
  for (let i = 0; i < count; i += 1) {
    if (at + 62 > end) return null;
    let p = at + 62 + (version >= 3 && buf.readUInt16BE(at + 60) & 0x4000 ? 2 : 0);
    let kept = Buffer.alloc(0);
    if (version === 4) { // the path is the one before it, less its last `drop` bytes, plus what follows
      let c = buf[p++], drop = c & 127;
      while (c & 128) { c = buf[p++]; drop = (drop + 1) * 128 + (c & 127); }
      if (!(drop <= prev.length)) return null;
      kept = prev.subarray(0, prev.length - drop);
    }
    const nul = buf.indexOf(0, p);
    if (nul < 0 || nul >= end) return null;
    prev = Buffer.concat([kept, buf.subarray(p, nul)]);
    if (!prev.length) return null;
    out.push(prev);
    at = version === 4 ? nul + 1 : at + ((nul - at + 8) & ~7);
  }
  while (at < end) { // the extensions: `link` says that more entries are in another file
    if (at + 8 > end || buf.toString('latin1', at, at + 4) === 'link') return null;
    at += 8 + buf.readUInt32BE(at + 4);
  }
  return at === end ? out : null;
}

// { state: 'yes' | 'no' | 'unknown', as }: does the index of the repository `at` (repo-state.cjs locate) hold files under `rel`, a folder
// relative to its top? `as` is the folder as the index spells it, which on Windows can differ in letter case.
function holds(at, rel) {
  if (!at) return { state: 'no', as: rel };
  if (!at.gitdir) return { state: 'unknown', as: rel };
  let buf;
  try {
    const file = path.join(at.gitdir, 'index');
    if (fs.statSync(file).size > MAX_BYTES) return { state: 'unknown', as: rel };
    buf = fs.readFileSync(file);
  } catch (e) { return { state: e.code === 'ENOENT' ? 'no' : 'unknown', as: rel }; } // no index file: nothing was ever staged
  let config = '';
  try { config = fs.readFileSync(path.join(at.common, 'config'), 'utf8'); } catch { /* git's defaults */ }
  const paths = /objectformat\s*=\s*"?sha256/i.test(config) ? null : pathsOf(buf);
  if (!paths) return { state: 'unknown', as: rel };
  const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const want = fold(`${rel}/`);
  const hit = paths.map((p) => p.toString('utf8')).find((p) => fold(p).startsWith(want));
  return hit ? { state: 'yes', as: hit.split('/').slice(0, rel.split('/').length).join('/') } : { state: 'no', as: rel };
}

module.exports = { holds, pathsOf };
