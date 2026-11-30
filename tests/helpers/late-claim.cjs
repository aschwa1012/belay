'use strict';
// late-claim.cjs — the detached process of late-check.cjs: it records that it started, waits for the port file, then makes one unkeyed
// claim of the operator on that owner (raw-claim.cjs tcp) and writes the owner's answer. argv: startedFile portFile outFile.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { writeAtomic } = require('./write-atomic.cjs');

const [, , started, portFile, out] = process.argv;
fs.writeFileSync(started, String(process.pid));
// The wait for the port file is not the step under test: the test writes it only after it has hard-killed the harness, waited for the check
// to end and started a new owner, which together can take longer than any short bound. It outlasts the test's own 120 s limit, so a test
// that failed or timed out still leaves no process behind for long.
const deadline = Date.now() + 130000;
const poll = setInterval(() => {
  if (Date.now() > deadline) { clearInterval(poll); process.exit(1); }
  let port;
  try { port = fs.readFileSync(portFile, 'utf8').trim(); } catch { return; }
  if (!port) return;
  clearInterval(poll);
  execFile(process.execPath, [path.join(__dirname, 'raw-claim.cjs'), port, 'tcp'], { windowsHide: true }, (e, stdout) => { writeAtomic(out, stdout || String(e)); });
}, 50);
