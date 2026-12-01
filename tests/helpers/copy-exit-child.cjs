'use strict';
// copy-exit-child.cjs — the process copy-read-exit.test.cjs runs for real. argv: <mode> <store dir>. TEMP already points at the test's scratch.
// It reads the store through withCopy and then ends in a way that leaves the copy in place (or not), so the test can look at the temp folder
// after the process is gone. Modes:
//   stall     the read's callback never settles; the process exits (process.exit) from inside it, as an adapter's shutdown does
//   end       the same, but the process ends by running out of work: the callback's promise has no handle, so the loop empties
//   rmfail    the first removal of the copy throws EPERM and the process exits before removeCopy's 20 ms retry timer runs
//   normal    three plain reads one after the other; reports what the exit handler did
//   noexit    stall, with every exit listener taken off first: the test's own control that a leftover copy is seen
// The last line of stdout is a JSON object the test reads.

const fs = require('node:fs');
const path = require('node:path');

const [mode, store, srcDir] = process.argv.slice(2);
const { withCopy } = require(path.join(srcDir, 'copy-read.cjs'));
const out = (o) => fs.writeSync(1, JSON.stringify(o) + '\n');
const COPY = /belay-ro\/\d+-[A-Za-z0-9]+$/;
const norm = (p) => String(p).split('\\').join('/');

const realRm = fs.rmSync;
const calls = [];
fs.rmSync = function rmSync(p, ...rest) {
  if (COPY.test(norm(p))) {
    calls.push(norm(p));
    if (mode === 'rmfail' && calls.length === 1) {
      setImmediate(() => process.exit(0)); // far inside the 20 ms wait
      const e = new Error(`EPERM: injected, rmdir '${p}'`); e.code = 'EPERM'; throw e;
    }
  }
  return realRm.call(this, p, ...rest);
};

const parent = path.join(process.env.TEMP, 'belay-ro');
const left = () => { try { return fs.readdirSync(parent); } catch { return []; } };
const base = process.listenerCount('exit');

(async () => {
  if (mode === 'stall' || mode === 'noexit') {
    await withCopy(store, async () => {
      if (mode === 'noexit') process.removeAllListeners('exit');
      setImmediate(() => process.exit(0));
      await new Promise(() => {});
    });
  } else if (mode === 'end') {
    await withCopy(store, () => new Promise(() => {}));
  } else if (mode === 'rmfail') {
    await withCopy(store, async () => 1);
  } else if (mode === 'normal') {
    const afterRead = [];
    for (let i = 0; i < 3; i++) { await withCopy(store, async () => 1); afterRead.push(left().length); }
    const mine = process.listenerCount('exit') - base;
    process.on('exit', () => out({ afterRead, exitHandlers: mine, removalCalls: calls.length, distinctDirs: new Set(calls).size }));
  }
})().catch((e) => { out({ error: String(e && e.stack || e) }); process.exit(1); });
