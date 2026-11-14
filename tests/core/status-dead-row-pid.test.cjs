'use strict';
// status.get's workers projection: a dead, stopped or paused row never reads pid-alive, even when its recorded pid answers a pid
// check. The seam is the real reuse: the pid planted in each row is this test process's own, a live process that is not the worker,
// which is what Windows hands a freed pid number to. Every other state keeps the pid check, `idle` included (a Codex row reads idle
// before its process has exited), so a live state added to the no-process set fails here.

const { test } = require('node:test');
const assert = require('node:assert');
const { sandbox, cleanup, callerFor } = require('./helpers.cjs');

test('status.get: a dead, stopped or paused row over a reused pid is not pid-alive; starting, running, stopping and idle rows over it are', async () => {
  const dir = sandbox();
  let c = null;
  try {
    c = await require('../../src/core/index.cjs').openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
    await c.run.attach({ adapter_pid: process.pid });
    const states = ['starting', 'running', 'stopping', 'idle', 'dead', 'stopped', 'paused'];
    for (const state of states) {
      await c.worker.write({ id: `w-${state}`, substrate: 'claude-code', pid: process.pid, state, mid_turn: false, ...(state === 'paused' ? { paused_by: 'operator:1', paused_at: Date.now() } : {}) });
    }
    const st = await c.status.get({});
    const alive = Object.fromEntries(st.workers.map((w) => [w.state, w.pid_alive]));
    assert.deepStrictEqual(alive, { starting: true, running: true, stopping: true, idle: true, dead: false, stopped: false, paused: false }, JSON.stringify(st.workers.map((w) => [w.id, w.state, w.pid, w.pid_alive])));
    for (const w of st.workers) assert.strictEqual(w.pid, process.pid, 'the recorded pid is still reported as recorded');
  } finally {
    if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } try { await c.close(); } catch { /* best effort */ } }
    cleanup(dir);
  }
});
