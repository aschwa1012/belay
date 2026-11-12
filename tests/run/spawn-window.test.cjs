'use strict';
require('../helpers/tmp.cjs');
// spawn-window.test.cjs — the window between a spawn's assignment and its first message, a worker's stand-downs one at a time, and the bound on a place in the lease-move
// queue. Real core, real manager and compose over the fake Claude Code (sd-rig.cjs). The "seam" is an awaited delay put around a step of the spawn (the memory preface, the
// pause hold after the launch), so the window the real steps leave open is open as long as the test needs, with no CPU load.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { rig, until, endedBefore, held, fwd } = require('./sd-rig.cjs');
const MP = require('../../src/run/memory-preface.cjs');
const LG = require('../../src/run/launch-gate.cjs');
const LM = require('../../src/run/lease-move.cjs');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const first = (r, id, re) => r.linesOf(id).find((l) => l.kind === 'turn' && re.test(l.text || ''));
// Put a delay after a step of the spawn; undone when the test ends.
function seam(r, mod, name, ms) {
  const real = mod[name];
  mod[name] = async (...a) => { const v = await real(...a); await pause(ms); return v; };
  r.atEnd(() => { mod[name] = real; });
}

test('a move queued behind a spawn runs after the spawn has written its first message, and stands the new worker down as any holder', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  seam(r, MP, 'preface', 1500); // the slow part between the assignment and the launch
  const S = r.spawn('w9', T.id).catch((e) => e);
  await until(async () => (await r.holder(T.id)) === 'w9'); // the spawn's assignment is in; it is inside the seam now
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w3' }); // queued behind the spawn
  await S;
  assert.equal(a.previous_holder.worker_id, 'w9');
  assert.ok(['told', 'interrupted'].includes(a.previous_holder.how), JSON.stringify(a.previous_holder));
  assert.equal(a.delivered.sent, true);
  const w9first = await until(() => first(r, 'w9', /Task: do T/)); const w3task = await until(() => first(r, 'w3', /Task: do T/)); // the fake logs a turn when it reads the message, a moment after the write
  assert.ok(w9first && w3task && w9first.seq < w3task.seq, "w9 was written its first message before w3 was written the task: the move did not run in the spawn's window");
  assert.ok(endedBefore(r.linesOf('w9'), r.linesOf('w3'), /Task: do T/), 'and every turn w9 started, the notice turn included, had ended before w3 was written the task');
  assert.equal(await r.holder(T.id), 'w3');
});

test('a move made behind the adapter while the spawn prepares abandons the start before the process is launched', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  seam(r, MP, 'preface', 1000);
  const S = r.spawn('w9', T.id);
  await until(async () => (await r.holder(T.id)) === 'w9');
  await r.core.task.assign({ task_id: T.id, worker_id: 'w3' }); // the operator's CLI, or another adapter: not in this adapter's queue
  await assert.rejects(S, (e) => { assert.equal(e.code, 'E_PRECONDITION'); assert.match(e.message, /lease moved again.*leased to w3.*NEW worker id/); return true; });
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 0, 'w9 was sent nothing');
  assert.equal(await r.holder(T.id), 'w3');
  const row = await r.core.worker.get({ worker_id: 'w9' });
  assert.equal(row.state, 'dead');
  assert.equal(row.pid, null, 'no process was ever launched for it');
});

test('a move made behind the adapter after the process is launched, before the first message is written, ends the start and the process', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  seam(r, LG, 'holdIfPaused', 1000); // after the launch, in the step just before the first message
  const S = r.spawn('w9', T.id);
  await until(async () => (await r.holder(T.id)) === 'w9');
  await until(async () => { try { return (await r.core.worker.get({ worker_id: 'w9' })).pid; } catch { return null; } }); // the process exists
  await r.core.task.assign({ task_id: T.id, worker_id: 'w3' });
  await assert.rejects(S, (e) => { assert.equal(e.code, 'E_PRECONDITION'); assert.match(e.message, /lease moved again.*leased to w3/); return true; });
  const row = await r.core.worker.get({ worker_id: 'w9' });
  assert.equal(row.state, 'dead');
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 0, 'the first message was never written');
  await until(() => !alive(row.pid)); // the process the launch started is gone
});

test('a stand-down of a worker whose start has not written its first message abandons the start', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  seam(r, MP, 'preface', 1000);
  const S = r.spawn('w9', T.id);
  await until(async () => (await r.holder(T.id)) === 'w9');
  await r.core.task.assign({ task_id: T.id, worker_id: 'w3' });
  const sd = await r.m.standDown({ worker_id: 'w9', task_id: T.id, kind: 'reassigned', to: 'w3' }); // a stand-down outside the queue
  assert.equal(sd.how, 'not_running'); assert.match(sd.because, /start is abandoned/);
  await assert.rejects(S, (e) => { assert.match(e.message, /moved to another worker while it was starting.*abandoned before its first message/); return true; });
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 0);
});

test('two tasks of one worker moved at once: the worker reads two notices, one after the other, and is not stopped', async (t) => {
  const { r, T } = await held(t);
  const U = await r.task('do U', 'b.js');
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  const B = r.compose.assign({ task_id: U.id, worker_id: 'w3' }); // another task of the same worker, moved at the same moment: one interrupt in flight at a time
  await until(() => r.received().some((x) => /no longer yours/.test(x.text)));
  r.open();
  const [a, b] = await Promise.all([A, B]);
  assert.ok(['told', 'interrupted'].includes(a.previous_holder.how), JSON.stringify(a.previous_holder));
  assert.ok(['told', 'interrupted'].includes(b.previous_holder.how), JSON.stringify(b.previous_holder));
  assert.equal(a.delivered.sent, true); assert.equal(b.delivered.sent, true);
  assert.notEqual(r.m._worker('w1').state, 'stopped');
  const notices = r.received().filter((x) => /no longer yours/.test(x.text)).map((x) => x.text);
  assert.equal(notices.length, 2);
  assert.ok(notices.some((n) => n.includes(`task ${T.id} is no longer yours`)) && notices.some((n) => n.includes(`task ${U.id} is no longer yours`)), 'one notice for each task (which comes first depends on which move reached the worker first)');
});

test('a holder that had to be stopped does not "go on" with its other tasks: no shared-tree claim, and it is said to have stopped', async (t) => {
  const r = await rig(t, { gated: true, FAKE_IGNORE_INTERRUPT: '1', BELAY_INTERRUPT_MS: '300' });
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'stopped');
  assert.equal(a.previous_holder.shares_tree, undefined, 'a stopped worker shares nothing');
  assert.deepEqual(a.previous_holder.also_stopped, [U.id]);
  await until(() => first(r, 'w2', /Task: do T/));
  assert.doesNotMatch(r.received().map((x) => x.text).filter((x) => /Task: do T/.test(x)).pop(), /goes on with it/);
});

test('a place in the queue that is never given back cannot block a task for ever: the next move is refused E_BUSY naming it', async () => {
  process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_MOVE_WAIT_MS = '300';
  try {
    const stuck = await LM.hold('task-guard', 'a start that never ends');
    await assert.rejects(LM.hold('task-guard', 'a task_assign'), (e) => {
      assert.equal(e.code, 'E_BUSY');
      assert.match(e.message, /a task_assign waited .* for a start that never ends on task-guard, which has not finished/);
      return true;
    });
    stuck.release();
    const next = await LM.hold('task-guard', 'a later move'); // the refused move gave its place back, and so did the stuck one
    next.release();
  } finally { delete process.env.BELAY_MOVE_WAIT_MS; }
});

test('a spawn that fails after its move for another reason says what is true now: the task is open, the old holder was stood down, the id is used', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.m._waitTurn('w1', 20000);
  const real = LG.holdIfPaused; // a failure after the launch that is not about the lease (the seam throws where a launch error, a budget or readiness would)
  LG.holdIfPaused = async () => { const e = new Error('the seam: launch failed'); e.code = 'E_SEAM'; throw e; };
  r.atEnd(() => { LG.holdIfPaused = real; });
  await assert.rejects(r.spawn('w9', T.id), (e) => {
    assert.equal(e.code, 'E_SEAM', 'the code is the error\'s own');
    assert.match(e.message, /the seam: launch failed/);
    assert.match(e.message, new RegExp(`After the move: ${T.id} is open, with no lease.*w1 was told the task moved and stood down.*w9 is a dead row.*task_assign.*NEW worker id`));
    assert.equal(e.detail.state_stated, true);
    return true;
  });
  const now = await r.lease(T.id);
  assert.equal(now.state, 'open'); assert.equal(now.holder, undefined, 'what the message says is what the store says');
  assert.equal((await r.core.worker.get({ worker_id: 'w9' })).state, 'dead');
  assert.ok(r.received().some((x) => /no longer yours/.test(x.text)), 'w1 was told');
});

test('a worker still starting is waited for within the bound, and then told', async (t) => {
  const r = await rig(t, { BELAY_INTERRUPT_MS: '5000' });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  const gate = fwd(path.join(r.dir, 'init-gate'));
  process.env.FAKE_INIT_GATE_FILE = gate; // read by the fake of the NEXT worker started
  const S = r.spawn('w9', T.id).catch((e) => e);
  await until(() => r.received().some((x) => /Task: do T/.test(x.text))); // w9 has been written its first message and has not said it is ready
  delete process.env.FAKE_INIT_GATE_FILE;
  assert.equal(r.m._worker('w9').readyAt, undefined);
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w3' }); // the move behind the spawn: stands w9 down
  const early = await Promise.race([A.then(() => 'answered'), pause(300).then(() => 'waiting')]); // a negative: nothing to wait on while w9 is not ready
  assert.equal(early, 'waiting', 'the stand-down waits for the starting worker to be ready');
  fs.writeFileSync(gate, 'go'); // the fake says init: ready
  const a = await A;
  assert.ok(['told', 'interrupted'].includes(a.previous_holder.how), JSON.stringify(a.previous_holder));
  assert.ok(r.received().some((x) => /no longer yours: its lease moved to w3/.test(x.text)), 'w9 read the notice');
  await S;
  assert.equal(a.delivered.sent, true);
});

test('a worker that never becomes ready is stopped by the stand-down once the bound passes', async (t) => {
  const r = await rig(t, { BELAY_INTERRUPT_MS: '400' });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w3', 20000);
  process.env.FAKE_INIT_GATE_FILE = fwd(path.join(r.dir, 'never-opened'));
  const S = r.spawn('w9', T.id).catch((e) => e);
  await until(() => r.received().some((x) => /Task: do T/.test(x.text)));
  delete process.env.FAKE_INIT_GATE_FILE;
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w3' });
  assert.equal(a.previous_holder.how, 'stopped', JSON.stringify(a.previous_holder));
  assert.match(a.previous_holder.because, /still starting.*not ready within 400 ms/);
  await S; // the spawn ends: it was stopped before it was ready
  assert.equal(r.m._worker('w9').state, 'stopped');
});
