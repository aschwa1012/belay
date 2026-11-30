'use strict';
// write-atomic.cjs — how a fixture hands a file to the test that waits for it. A plain writeFileSync creates the file and then fills it,
// so a reader that waits for the file to exist can open it empty or half written. This writes under another name in the same folder and
// renames it into place: the name the reader waits on never holds a partial content. A rename a virus scanner or another reader refuses
// for a moment (EPERM, EBUSY, EACCES) is retried every 25 ms for about 2 s; after that, and for any other error, it throws the last error.
// There is no copy fallback: a copy would expose partial content on the target name.

const fs = require('node:fs');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_EVERY_MS = 25;
const RETRY_FOR_MS = 2000;
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  const t0 = Date.now();
  for (;;) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (!RETRY_CODES.has(e && e.code) || Date.now() - t0 >= RETRY_FOR_MS) throw e;
      sleepSync(RETRY_EVERY_MS);
    }
  }
}

module.exports = { writeAtomic };
