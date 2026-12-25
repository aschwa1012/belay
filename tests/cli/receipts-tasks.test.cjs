'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// receipts-tasks.test.cjs — the tasks `belay receipts` lists apart from the workers' blocks (a block shows one task): who holds or held each, on a live
// run and on a closed store, and which one may be called unassigned.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');

const { openCore } = require('../../src/core/index.cjs');
const { holderOf } = require('../../src/cli/cmd-receipts.cjs');
const { ROOT, CLI, sandbox, cleanup } = require('./stop-helpers.cjs');

const RUN = 'run-tasks';
const args = (dataDir, ...more) => [CLI, 'receipts', RUN, '--data', dataDir, ...more];

// w1 handed `two` back, had `five` when it was cancelled, and holds `three` and `seven`; w2 died with `six` and `eight`; nobody had `four`.
// A worker's block shows its newest: `seven`, and for w2 the one whose lease its death released last, which is either.
async function plant(dataDir) {
  const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid } });
  try {
    await orch.run.attach({ adapter_pid: process.pid });
    for (const id of ['w1', 'w2']) await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', started_at: Date.now() });
    const give = async (task_id, worker_id) => { await orch.task.create({ id: task_id, spec: task_id }); return orch.task.assign({ task_id, worker_id }); };
    const two = await give('two', 'w1');
    const w1 = await openCore({ dataDir, caller: { role: 'worker', worker_id: 'w1', run_id: RUN, pid: process.pid } });
    try { await w1.lease.release({ lease_id: two.new_lease.id, result: { summary: 'the second one' } }); } finally { await w1.close(); }
    await give('five', 'w1');
    await orch.task.cancel({ task_id: 'five' });
    for (const [t, w] of [['three', 'w1'], ['seven', 'w1'], ['six', 'w2'], ['eight', 'w2']]) await give(t, w);
    await orch.worker.write({ id: 'w2', state: 'dead', exited_at: Date.now(), exit_code: 1, death_established_by: 'test' }); // its leases are released, and the tasks are open again
    await orch.task.create({ id: 'four', spec: 'four' });
  } finally { await orch.shutdownOwner(); await orch.close(); }
}

// The owner of a live run is bound, and leaves a released lease out of task.list for a command it has not checked. The planting needs an owner that believes
// its callers, so the folder is opened again here. The owner is this process, so the command must not block it: spawn, not spawnSync.
async function readLive(dataDir) {
  const owner = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false, ownerOpts: { mode: 'bound', operatorCheck: async () => ({ ok: true }) } }); // the check itself (a process snapshot) is not under test: the step log's read asks for it
  try {
    await owner.becomeOwner();
    return await new Promise((resolve) => {
      const p = spawn(process.execPath, args(dataDir), { cwd: ROOT, windowsHide: true });
      let out = ''; p.stdout.on('data', (d) => { out += d; }); p.once('close', () => resolve(out));
    });
  } finally { await owner.shutdownOwner(); await owner.close(); }
}

test('receipts: a task in no worker\'s block names who holds, held or handed it back; only one nobody ever had is called unassigned', async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`;
  try {
    await plant(dataDir);
    const live = await readLive(dataDir);
    assert.match(live, /^task two \(released\) {2}handed back by w1 /m);
    assert.match(live, /^task three \(assigned\) {2}held by w1 /m);
    assert.match(live, /^unassigned task four \(open\) /m);
    for (const re of [/^task five \(cancelled\) {2}checks /m, /^task (six|eight) \(open\) {2}checks /m]) assert.match(live, re, 'somebody had it, and the live read is not told who');

    const closed = (...more) => spawnSync(process.execPath, args(dataDir, ...more), { cwd: ROOT, windowsHide: true, encoding: 'utf8' }).stdout;
    const j = JSON.parse(closed('--json'));
    assert.deepStrictEqual(j.other_tasks.map((t) => `${t.id.replace('eight', 'six')} ${t.holder.how} by ${t.holder.id}`).sort(), ['five last held by w1', 'six last held by w2', 'three held by w1', 'two last held by w1']);
    assert.strictEqual(j.other_tasks.find((t) => t.id === 'two').handoff.by, 'w1');
    assert.deepStrictEqual(j.unassigned_tasks.map((t) => t.id), ['four']);
    assert.match(closed(), /^task two \(released\) {2}last held by w1 {2}checks [^]*?^ {2}handoff by release[^\n]* by w1[^]*?^ {4}summary the second one$/m);
  } finally { cleanup(dir); }
});

test('receipts: a lease that ran out, or one of a run that is over, is not called held; one its holder still works under is', () => {
  const how = (lease, ended) => holderOf({ lease: { holder: 'w1', holder_role: 'worker', ...lease } }, ended).how;
  assert.deepStrictEqual([how({ expired: false }), how({ expired: true }), how({ expired: true, held_through_expiry: true }), how({ expired: false }, true)], ['held', 'last held', 'held', 'last held']);
});
