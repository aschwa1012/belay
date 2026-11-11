'use strict';
// status-busy-owner.test.cjs — the owner rung of the status ladder. The paid run read `verdict: stopped` once on a live run: the owner did not answer the 300 ms ping, so the
// owner rung was not established and the ladder dropped to stopped. What is established: a ping can time out on a loaded host while the owner is alive (the checks of a merge
// run as separate processes and the host's CPU is shared), and an owner pid that is alive with a pipe that took the request is not "stopped".
//   - the pipe took the request and nothing answered (E_TIMEOUT, invariant 7's wedged case): one longer request, then `degraded`, the rung naming the live pid;
//   - no pipe at all (ENOENT: the lock is stale, its pid reused by another process): `stopped`, as before, whatever that pid is doing.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
const unresponsive = core('unresponsive.cjs');
const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');

async function wedged(dir, ms) {
  const child = spawn(process.execPath, [`${ROOT}/tests/core/fixtures/owner-wedged.cjs`, dir, String(ms), String(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; });
  for (let i = 0; i < 1200 && !/WEDGED/.test(buf); i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.match(buf, /WEDGED/, `the owner did not start: ${buf}`);
  return child;
}
const stop = (child) => { if (child && child.exitCode === null) { try { process.kill(child.pid); } catch { /* gone */ } } };

test('an owner whose pipe takes the request and does not answer reads degraded with the live pid named, never stopped', async () => {
  const dir = sandbox(); let child = null; let c = null;
  try {
    child = await wedged(dir, 6000);
    unresponsive.reset();
    c = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'r-wedge' }), embed: false });
    const st = await c.status.get({ run_id: 'r-wedge' });
    const rung = st.rungs.find((r) => r.rung === 'owner-alive');
    assert.strictEqual(rung.established, false);
    assert.match(rung.by, /pid \d+ is alive and took the request without answering/);
    assert.match(rung.by, /slow under load, or wedged\)?,? so the owner is not established/);
    assert.strictEqual(rung.detail.timed_out, true);
    assert.strictEqual(st.verdict, 'degraded');
  } finally { stop(child); if (c) await c.close(); cleanup(dir); }
});

test('a stale lock whose pid belongs to an unrelated live process (no pipe) reads stopped, not degraded', async () => {
  const dir = sandbox();
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true, stdio: 'ignore' });
  let c = null;
  try {
    const o = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'r1' }), embed: false });
    await o.task.create({ spec: 'x' }); await o.run.attach({ adapter_pid: process.pid });
    await o.shutdownOwner(); await o.close();
    const lockDir = path.join(dir, 'owner.lock'); fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: sleeper.pid, pipe: `\\\\.\\pipe\\belay-nonexistent-${sleeper.pid}`, listening: true }));
    unresponsive.reset();
    c = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'r1' }), embed: false, noElect: true });
    const st = await c.status.get({ run_id: 'r1' });
    const rung = st.rungs.find((r) => r.rung === 'owner-alive');
    assert.strictEqual(rung.established, false);
    assert.match(rung.by, /no owner listens on its pipe .*the lock is stale or its pid was reused/);
    assert.strictEqual(rung.detail.timed_out, false);
    assert.match(rung.by, /bounded ping over \S+ \(300 ms\)/);
    assert.ok(!/1500/.test(rung.by), `no second ping was sent, so the text names none: ${rung.by}`);
    assert.strictEqual(st.verdict, 'stopped', 'nothing is listening: a live unrelated pid does not make the system degraded');
  } finally { try { process.kill(sleeper.pid); } catch { /* gone */ } if (c) await c.close(); cleanup(dir); }
});
