'use strict';
// write-atomic.cjs — how a fixture hands a file to the test that waits for it. A plain writeFileSync creates the file and then fills it,
// so a reader that waits for the file to exist can open it empty or half written. This writes under another name in the same folder and
// renames it into place: the name the reader waits on never holds a partial content.

const fs = require('node:fs');

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); } catch {
    // Windows refuses to replace a file a reader has open at that instant; the content is complete in `tmp`, so fall back to a copy
    // (copyFileSync is one call over a complete file) and drop the temporary name.
    try { fs.copyFileSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
  }
}

module.exports = { writeAtomic };
