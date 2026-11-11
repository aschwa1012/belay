'use strict';
// status-own-turn.test.cjs — worker-responsive holds a worker to the window when its own stream shows an open turn, even if the row's mid_turn is clear
// (a turn Claude Code started itself); a worker that finished its turn owes nothing and the rung says it is between turns.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sandbox, cleanup, callerFor } = require('./helpers.cjs');

test('an open turn the row does not know about still raises degraded; a finished turn does not', async () => {
  const dir = sandbox();
  let c = null;
  try {
    c = await require('../../src/core/index.cjs').openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
    await c.run.attach({ adapter_pid: process.pid });
    await c.worker.write({ id: 'w9', substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: false });
    fs.mkdirSync(path.join(dir, 'workers', 'w9'), { recursive: true });
    const file = path.join(dir, 'workers', 'w9', 'stream.jsonl');
    const call = JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() - 600000).toISOString(), message: { id: 'm', model: 'm', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'sleep 999' } }] } });
    fs.writeFileSync(file, `${call}\n`);
    const old = new Date(Date.now() - 120000); fs.utimesSync(file, old, old);
    let st = await c.status.get({});
    const by = (n) => st.rungs.find((r) => r.rung === n);
    assert.strictEqual(by('worker-responsive').established, false, 'a quiet stream with an open turn is a stall even when the row says mid_turn clear');
    assert.strictEqual(by('worker-responsive').detail.workers[0].owes_work_by, 'its stream: a turn is open');
    assert.strictEqual(st.verdict, 'degraded');
    fs.appendFileSync(file, `${JSON.stringify({ type: 'result', result: 'done' })}\n`); fs.utimesSync(file, old, old);
    st = await c.status.get({});
    assert.strictEqual(by('worker-responsive').established, true, 'a finished turn owes nothing');
    assert.match(by('worker-responsive').by, /1 worker is between turns, not working now/);
  } finally {
    if (c) { try { await c.shutdownOwner(); } catch { /* best effort */ } try { await c.close(); } catch { /* best effort */ } }
    cleanup(dir);
  }
});

test('a worker that released its lease owes no hand-back; one that still holds a lease says it does', async () => {
  const dir = sandbox();
  let c = null; let w = null;
  try {
    const { openCore } = require('../../src/core/index.cjs');
    c = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
    await c.run.attach({ adapter_pid: process.pid });
    for (const id of ['done1', 'holds1']) await c.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: false, session_id: 's-' + id, last_event_at: Date.now() });
    const t1 = await c.task.create({ spec: 'a' }); const t2 = await c.task.create({ spec: 'b' });
    const a1 = await c.task.assign({ task_id: t1.id, worker_id: 'done1' });
    await c.task.assign({ task_id: t2.id, worker_id: 'holds1' });
    w = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'done1' }), embed: false });
    await w.lease.release({ lease_id: a1.new_lease.id, reason: 'done' });
    const st = await c.status.get({});
    const rung = st.rungs.find((r) => r.rung === 'worker-responsive');
    const by = Object.fromEntries(rung.detail.workers.map((x) => [x.id, x]));
    assert.strictEqual(by.done1.holds_task, null, 'a worker that handed back owes no hand-back');
    assert.strictEqual(by.holds1.holds_task, t2.id, 'a worker that holds a live lease owes one');
    assert.match(rung.by, /2 workers are between turns, not working now \(1 holds a task and owes its hand-back\)/);
  } finally {
    for (const x of [w, c]) if (x) { try { await x.shutdownOwner(); } catch { /* best effort */ } try { await x.close(); } catch { /* best effort */ } }
    cleanup(dir);
  }
});
