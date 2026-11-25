'use strict';
require('../helpers/tmp.cjs');
// The failed-step wake on open or handed-back work, its worker stopped or killed: it names task_assign, the act that lifts the halt, and never offers a restart as
// an exit of its own (a restart alone lifts nothing). The assign stays whole inside the cap whatever the stopper (one word or three), the step name and the id
// lengths (36, 64 and 100 characters); the note on the restart, the step and the stopper give way first. Both halves of the sentence are done against the real core.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const WF = require('../../src/run/wake-fit.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');

const test = guarded(nodeTest);
const REMEDY = 'task_assign the task', NOTE = ' (worker_restart first to keep this worker)';
const wake = (id, step, cause) => PW.wakeOf({ exception: 'E8', task_id: id, trigger: { table: 'task', id, seq: 123456 }, field: step, seq: 1, key: 'k', detail: { step, error: `builder ${'z'.repeat(64)} ${cause}; ${REMEDY}${NOTE}; belay does not undo that` } }).text;

test('the wake keeps task_assign whole with ids of 36, 64 and 100 characters, every step name and either stopper', () => {
  for (const id of ['11111111-aaaa-bbbb-cccc-111111111111', 'x'.repeat(64), 'y'.repeat(100)]) for (const step of ['build', 'fix_eval', 'fix_conflict', 'restart_silent', 'relaunch']) for (const cause of ['stopped by orchestrator', 'stopped by an unrecorded stopper', "killed by an operator's command"]) {
    const t = wake(id, step, cause);
    assert.ok(t.includes(REMEDY), `${id.length} ${step}: ${t}`);
    assert.ok(Buffer.byteLength(t) <= WF.CAP, `${Buffer.byteLength(t)} bytes: ${t}`);
    assert.ok(t.includes(id), `the task id whole: ${t}`);
    assert.ok(!t.includes('worker_restart') || t.includes(`${REMEDY}${NOTE}`), `the restart is named only as the note on the assign, whole: ${t}`);
    assert.ok(t.endsWith(' Halted.'), t);
  }
  assert.ok(wake('11111111-aaaa-bbbb-cccc-111111111111', 'build', 'stopped by an unrecorded stopper').includes(`Step build failed: stopped by an unrecorded stopper; ${REMEDY}${NOTE}`), 'with room, the whole sentence');
});

const restart = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir, stopped_by: null });
const liveE8 = (e, root) => e.watcher.active().some((x) => x.exception === 'E8' && x.task_id === root && !x.lifted);
for (const [seed, worker] of [['E8/open', 'bx'], ['E8/released', 'build-r']]) test(`${seed}: the real wake names task_assign; a restart alone lifts nothing; restart first, then task_assign to the same worker, lifts the halt`, async () => {
  const e = await M.env({ label: `e8-assign-${worker}` });
  try {
    const c = await C.SEEDS[seed].run(e);
    const [w] = (await e.poll()).filter((x) => x.exception === 'E8');
    assert.ok(w.text.includes(`stopped by an unrecorded stopper; ${REMEDY}`), w.text);
    assert.doesNotMatch(w.text, /worker_restart it or/);
    await assert.rejects(e.orch.task.assign({ task_id: c.origin, worker_id: worker }), 'the stopped worker cannot take it before a restart');
    for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r));
    await restart(e, worker);
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.equal(liveE8(e, c.root), true, 'a restart alone lifts nothing');
    await e.orch.task.assign({ task_id: c.origin, worker_id: worker });
    await e.poll();
    assert.equal(M.leaseOf(e, c.origin).holder, worker);
    assert.equal(liveE8(e, c.root), false, 'the assign lifts the halt');
  } finally { await e.close(); }
});
