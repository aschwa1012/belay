'use strict';
require('../helpers/tmp.cjs');
// stall-second.test.cjs - a worker's turn that ends without a hand-back writes no task, step or integration row, so a later stall looks like the first one
// to a check that compares those rows. When a usage limit cuts both the worker's turn and the orchestrator's answer to it, the stall wake is all that is
// left to start the run again. The rows are the real core's; the clock is injected: no sleep, no process.

const test = require('node:test');
const assert = require('node:assert');
const M = require('./policy-matrix-env.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const MIN = 60000;

test('a second stall after another failed turn is told within about an hour, however long the first one lasted, and not at a faster pace', async () => {
  const e = await M.env({ label: 'stall-second' });
  try {
    const task = await e.orch.task.create({ spec: 'work', acceptance: M.PASS, policy: M.PLAN });
    const wc = await e.worker('b1');
    const { new_lease: lease } = await e.orch.task.assign({ task_id: task.id, worker_id: 'b1' });
    const before = (await M.rowOf(e, task.id)).seq;
    const c = { t: Date.now() };
    const row = (over) => e.orch.worker.write({ id: 'b1', state: 'running', last_event_at: c.t, ...over });
    const w = createStallWatcher({ core: e.h, runId: M.RUN, now: () => c.t, pidAlive: () => true });
    // Polls every 10 s for `ms` over the rows the core holds. -> [{ min: since the call, id }]
    const quiet = async (ms) => {
      await e.poll();
      const workers = (await e.h.worker.list({})).workers, snap = e.watcher.snapshot(), out = [], from = c.t;
      for (; c.t <= from + ms; c.t += 10000) for (const wake of w.poll(new Map(), snap, workers)) out.push({ min: Math.round((c.t - from) / MIN), id: wakeId(M.RUN, wake) });
      return out;
    };
    // The orchestrator messages the worker, and its turn fails ten minutes later: the rows a run manager and the lease keep-alive write.
    const failedTurn = async (turn) => {
      await row({ turns: turn - 1, mid_turn: 1 });
      await wc.lease.renew({ lease_id: lease.id, ttl_ms: 60000 });
      assert.deepStrictEqual(await quiet(4 * MIN), [], 'a worker mid-turn is not a stall');
      c.t += 6 * MIN;
      await row({ turns: turn, mid_turn: 0, turn_error: { turn, subtype: 'error_during_execution' } });
    };
    await failedTurn(1);
    const first = await quiet(200 * MIN);
    assert.deepStrictEqual(first.map((x) => x.min), [2, 4, 8, 16, 32, 64, 124, 184]);
    await failedTurn(2);
    const second = await quiet(130 * MIN);
    assert.strictEqual((await M.rowOf(e, task.id)).seq, before, 'no turn, message or renewal wrote the task row');
    assert.deepStrictEqual(second.map((x) => x.min), [64, 124]);
    assert.strictEqual(new Set(first.concat(second).map((x) => x.id)).size, first.length + second.length, 'no wake has the id of one already delivered');
  } finally { await e.close(); }
});
