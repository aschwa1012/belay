'use strict';
// rig-teardown.cjs — how a test that runs a real adapter on a sandbox repository puts it away (not a test file).
//
// The adapter owns the store and has run git for its worktrees. Adapter.close() ends stdin and waits at most 5 s; on a loaded machine that bound can
// pass, the adapter is killed, and the process is not gone the instant kill() returns. Removing the sandbox at that moment fails EBUSY/EPERM on Windows,
// and as the throw came from the test's own t.after hook it failed a test whose assertions had all passed. So: wait for the REAL event (the process
// exiting, bounded), then remove with a few short retries, and when the directory is still held leave it to the exit sweep of tests/helpers/tmp.cjs
// (which records every mkdtemp directory and removes it when the test process ends). A teardown never throws for a busy directory.

const fs = require('node:fs');

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };

// -> true when removed, false when still held after the retries (the exit sweep takes it).
function removeDir(dir, { rm = fs.rmSync, tries = 8, wait = sleepSync } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try { rm(dir, { recursive: true, force: true }); return true; } catch (e) {
      if (!e || !BUSY.has(e.code)) throw e;
      wait(50 * (i + 1));
    }
  }
  return false;
}

const say = (opts, line) => (opts.err || ((l) => process.stderr.write(l)))(`${line}\n`);

// End the adapter and wait, bounded, for the process itself to be gone. -> true when it exited, false when the bound ran out (said on stderr).
async function settle(adapter, opts = {}) {
  await adapter.close(opts.closeMs);
  adapter.kill();
  const ms = opts.exitWaitMs ?? 10000;
  let timer;
  let exited = false;
  const bound = new Promise((r) => { timer = setTimeout(r, ms); timer.unref(); });
  try { await Promise.race([adapter.exited.then(() => { exited = true; }), bound]); } finally { clearTimeout(timer); }
  if (!exited) say(opts, `rig-teardown: adapter pid ${adapter.pid} did not exit within ${ms} ms; ${opts.dir || 'its sandbox'} may stay held`);
  return exited;
}

// -> true when the directory was removed. Gives up without throwing, and says so naming the adapter's pid and the directory.
async function teardown(adapter, dir, opts = {}) {
  await settle(adapter, { ...opts, dir });
  const removed = removeDir(dir, opts);
  if (!removed) say(opts, `rig-teardown: could not remove ${dir} (adapter pid ${adapter.pid}); left for the exit sweep`);
  return removed;
}

module.exports = { teardown, settle, removeDir };
