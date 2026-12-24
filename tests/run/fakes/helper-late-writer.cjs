'use strict';
// helper-late-writer.cjs — writes what it was given on stdin to its stdout once the file named in argv[2] exists (fake-claude.cjs FAKE_ERROR_EXIT).
const fs = require('node:fs');
let text = '';
process.stdin.on('data', (d) => { text += d; });
process.stdin.on('end', () => {
  process.stderr.write('ready');
  const t = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(t); process.stdout.write(text); } }, 5);
  setTimeout(() => clearInterval(t), 30000).unref(); // never left behind by a test that failed
});
process.stderr.on('error', () => { /* its reader exits first */ });
