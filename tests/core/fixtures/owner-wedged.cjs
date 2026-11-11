'use strict';
// owner-wedged.cjs — a LIVE but WEDGED store owner (review 3, MF3-1): it elects itself, prints READY,
// then blocks its event loop for argv[3] ms (pid alive, pipe accepting at the OS level, nothing
// answering) and exits. argv[2] is the data dir.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const { openCore } = require(path.join(ROOT, 'src', 'core', 'index.cjs'));

(async () => {
  const c = await openCore({ dataDir: process.argv[2], caller: { role: 'orchestrator', run_id: 'r-wedge', pid: process.pid }, embed: true });
  await c.task.create({ spec: 'elect' });
  if (process.argv[4]) await c.run.attach({ adapter_pid: Number(process.argv[4]) }); // argv[4]: a live pid to name as the run's adapter, for a test of the status ladder
  process.stdout.write('READY\n');
  // WEDGED is written synchronously just before the loop starts, so a test waits for it instead of guessing a delay.
  setTimeout(() => { fs.writeSync(1, 'WEDGED\n'); const end = Date.now() + Number(process.argv[3] || 8000); while (Date.now() < end) { /* wedged */ } process.exit(0); }, 200);
})().catch((e) => { console.log(JSON.stringify({ error: e.code || e.message })); process.exit(1); });
