'use strict';
// write-atomic.cjs — how a fixture hands a file to the test that waits for it. A plain writeFileSync creates the file and then fills it,
// so a reader that waits for the file to exist can open it empty or half written. This writes under another name in the same folder and
// renames it into place: the name the reader waits on never holds a partial content.

const fs = require('node:fs');

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file); // replaces an existing file in one step, also on Windows; a failure throws rather than falling back to a copy
}

module.exports = { writeAtomic };
