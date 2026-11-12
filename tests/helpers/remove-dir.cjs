'use strict';
// remove-dir.cjs — put a test directory away without letting a busy one fail the test. On Windows a folder a process still holds (or
// that antivirus is scanning) fails to delete with EBUSY/EPERM, and a throw from a finally or an after hook hides the result of a test
// whose assertions all passed. So: a few short retries, and a folder still held is left to the exit sweep of tests/helpers/tmp.cjs (which
// records every mkdtemp directory and removes it when the test process ends). Moved here from tests/mcp/rig-teardown.cjs, which re-exports it.

const fs = require('node:fs');

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };

// -> true when removed, false when still held after the retries (the exit sweep takes it). Any other error is raised.
function removeDir(dir, { rm = fs.rmSync, tries = 8, wait = sleepSync } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try { rm(dir, { recursive: true, force: true }); return true; } catch (e) {
      if (!e || !BUSY.has(e.code)) throw e;
      wait(50 * (i + 1));
    }
  }
  return false;
}

module.exports = { removeDir, BUSY, sleepSync };
