'use strict';
// copy-exit-core-child.cjs — the process copy-read-exit.test.cjs runs to put the product's own read in flight WITH THE COPY OPEN. argv:
// <path> <end> <data dir> <src/core dir>. TEMP already points at the test's scratch, and no owner answers, so the read is served from a copy.
//   path   single (one read) | batch (readBatch around one read)
//   end    exit (process.exit) | end (the loop empties) | throw (an uncaught exception)
// The read's Engine.handle is stalled AFTER the copy's Store is open, so the process ends while a database holds the copy, which on Windows
// cannot be deleted until it is closed.

const path = require('node:path');

const [which, end, dataDir, srcDir] = process.argv.slice(2);
const { Engine } = require(path.join(srcDir, 'engine.cjs'));
const { openCore } = require(path.join(srcDir, 'index.cjs'));

Engine.prototype.handle = async function stalled() {
  if (end === 'exit') setImmediate(() => process.exit(0));
  else if (end === 'throw') setImmediate(() => { throw new Error('uncaught, on purpose'); });
  await new Promise(() => {});
};

(async () => {
  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: 'live-1', pid: process.pid }, embed: false });
  if (which === 'batch') await core.readBatch(() => core.run.get({}));
  else await core.run.get({});
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(3); });
