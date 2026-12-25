'use strict';
require('../helpers/tmp.cjs');
// stand-down-real.test.cjs — the stand-down on every path a lease can leave a live worker, on the REAL core, the real run manager and the real compose,
// with the fake Claude Code executable (sd-rig.cjs: the fake's own turn log is what "nothing of the old holder ran after the new holder was sent the task" is asserted from).

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { rig, until, noneAfter, endedBefore, held, fwd } = require('./sd-rig.cjs');

test('worker_spawn onto a task a live worker holds: the holder is told and its notice turn ends first, nothing of it runs once the new worker has its task', async (t) => {
  const { r, T } = await held(t); // w1 holds T mid-turn: the gate holds its answers
  const out = r.compose.spawn({ substrate: 'claude-code', worktree: fwd(path.join(r.dir, 'wt')), prompt: 'go', worker_id: 'w9', task_id: T.id });
  await until(() => r.received().some((x) => /no longer yours: its lease moved to w9/.test(x.text)), 20000);
  // A negative with no event to wait on: the notice turn cannot end while the gate is closed, so the spawn must not have launched w9 or sent it anything.
  const early = await Promise.race([out.then(() => 'answered'), new Promise((res) => setTimeout(() => res('waiting'), 300))]);
  assert.equal(early, 'waiting', 'the spawn waits for the old holder notice turn');
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 1, "only w1's own first message carries the task");
  r.open();
  const o = await out;
  assert.equal(o.previous_holder.worker_id, 'w1');
  assert.ok(['told', 'interrupted'].includes(o.previous_holder.how), JSON.stringify(o.previous_holder));
  assert.equal(await r.holder(T.id), 'w9');
  const first = (await until(() => r.linesOf('w9').find((l) => l.kind === 'turn' && l.turn === 1))).seq;
  assert.deepEqual(noneAfter(r.linesOf('w1'), first), [], 'no turn of w1 started after w9 was sent its task');
  assert.ok(endedBefore(r.linesOf('w1'), r.linesOf('w9'), 1), 'every turn w1 started had ended before w9 was written its first message');
  assert.equal(r.m._worker('w1').taskId, null, 'its record no longer points at the lost task');
});

test('a paused holder stays paused; on resume it is told the task is no longer its own, is not told to continue it, and never sees the new lease', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w1', 20000); await r.m._waitTurn('w2', 20000);
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'paused');
  assert.equal(a.delivered.sent, true);
  const n0 = r.received().length;
  await r.m.resume({ worker_id: 'w1', by: 'orchestrator:1' });
  const text = (await until(() => r.received().length > n0 && r.received()[r.received().length - 1])).text;
  assert.match(text, new RegExp(`Task ${T.id} \\(its lease is now held by w2\\) is no longer yours`));
  assert.doesNotMatch(text, /continue your task|state=assigned|state assigned/i);
  assert.doesNotMatch(text, new RegExp(a.new_lease.id), "the new holder's lease id is not shown to it");
  assert.equal(r.m._worker('w1').taskId, null);
});

test('a holder of two tasks that loses one: the notice names only the lost task and says it still holds the other', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  await r.m._waitTurn('w1', 20000); await r.m._waitTurn('w2', 20000);
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.deepEqual(a.previous_holder.still_holds, [U.id]);
  const notice = r.received().find((x) => /no longer yours/.test(x.text)).text;
  assert.match(notice, new RegExp(`You still hold ${U.id}: that work stays yours.*End this turn now`));
  assert.doesNotMatch(notice, /tree/, 'it is not told to keep away from a tree its other task lives in');
  assert.equal(await r.holder(U.id), 'w1');
  assert.equal(r.m._worker('w1').taskId, U.id, 'its record follows the task it still holds');
});

test('a holder of two tasks that must be stopped: the answer names the task whose work stopped with it and what happens to it', async (t) => {
  const r = await rig(t, { gated: true, FAKE_IGNORE_INTERRUPT: '1', BELAY_INTERRUPT_MS: '300' });
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'stopped');
  assert.deepEqual(a.previous_holder.also_stopped, [U.id]);
  assert.match(a.previous_holder.note, new RegExp(`the work on ${U.id} too.*not renewed.*nothing wakes.*task_assign`));
  assert.equal(await r.holder(U.id), 'w1', 'U stays leased to the stopped worker until it runs out or is reassigned: the answer is where that is said');
});

test('background tasks the old holder started are stopped before the new holder is sent the task, and nothing of w1 runs afterwards', async (t) => {
  const r = await rig(t, { FAKE_BG_TASK: '1', FAKE_BG_TASK_MS: '1500' });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w1', 20000);
  await until(() => require('../../src/run/background.cjs').runningTasks(r.m._worker('w1')).length > 0);
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.ok(a.previous_holder.background_tasks_stopped >= 1, JSON.stringify(a.previous_holder));
  const newHolderTurn = (await until(() => r.linesOf('w2').find((l) => l.kind === 'turn' && l.turn === 2))).seq;
  const settle = Date.now() + 1800; // past the moment the background task would have ended on its own
  await until(() => Date.now() > settle);
  const late = noneAfter(r.linesOf('w1'), newHolderTurn);
  assert.deepEqual(late, [], 'neither a background task end nor a turn of its own after w2 was sent the task');
});

test('the notice turn is waited for: a holder whose notice turn never ends is stopped, and only then is the task sent', async (t) => {
  const r = await rig(t, { gated: true, BELAY_INTERRUPT_MS: '300' });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  const pending = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  const a = await pending; // the gate is never opened: the cut turn ends, the notice turn cannot
  assert.equal(a.previous_holder.how, 'stopped');
  assert.match(a.previous_holder.because, /did not end within/);
  assert.ok(await r.m._waitExit('w1', 20000), 'w1 is gone');
});

test('task_cancel: the holder is told, its turn ends, nothing of it runs afterwards, and its resume names the task as cancelled', async (t) => {
  const r = await rig(t, { FAKE_BG_TASK: '1', FAKE_BG_TASK_MS: '1500' });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.m._waitTurn('w1', 20000);
  await until(() => require('../../src/run/background.cjs').runningTasks(r.m._worker('w1')).length > 0);
  const c = await r.compose.cancel({ task_id: T.id, reason: 'not needed' });
  const done = r.mark() - 1;
  assert.ok(['told', 'interrupted'].includes(c.previous_holder.how), JSON.stringify(c.previous_holder));
  assert.ok(c.previous_holder.background_tasks_stopped >= 1);
  assert.equal(c.stood_down, undefined);
  const settle = done + 1800;
  await until(() => Date.now() > settle);
  assert.deepEqual(noneAfter(r.linesOf('w1'), done), [], 'nothing of w1 ran after the cancel answered');
  assert.match(r.m._worker('w1').lostNote, new RegExp(`Task ${T.id} \\(cancelled: not needed\\) is no longer yours`));
});

test('an old holder this session did not launch: the task is withheld from the new holder with a remedy that works', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait');
  await r.core.worker.write({ id: 'ghost', substrate: 'claude-code', state: 'running', pid: process.pid, worktree: fwd(r.dir), task_id: T.id }).catch(() => {});
  await r.core.task.assign({ task_id: T.id, worker_id: 'ghost' });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'no_channel');
  assert.equal(a.delivered.sent, false);
  assert.match(a.delivered.reason, /belay worker kill ghost.*task_assign for .* to w2 again.*has NOT been told/);
  assert.doesNotMatch(a.delivered.reason, /worker_message/, 'worker_message neither sends the hand-back rule nor moves the record, so it is not named as the remedy');
  assert.equal(await r.holder(T.id), 'w2', 'the lease moved; the answer says the new holder was not told');
});

test('reassign mid-turn: the cut turn and the notice turn are over before the new holder has its task, and nothing of the old holder runs after', async (t) => {
  const r = await rig(t, { gated: true });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  const pending = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  await until(() => r.received().some((x) => /no longer yours/.test(x.text)));
  // A negative with no event to wait on: the gate holds the notice turn, so the assign must still be waiting and w2 must have been sent nothing.
  const early = await Promise.race([pending.then(() => 'answered'), new Promise((res) => setTimeout(() => res('waiting'), 300))]);
  assert.equal(early, 'waiting', 'the assign waits for the notice turn to end');
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 1, "only w1's own first message carries the task");
  r.open(); // the notice turn answers once the gate is open
  const a = await pending;
  assert.equal(a.previous_holder.how, 'interrupted');
  const newHolderTurn = (await until(() => r.linesOf('w2').find((l) => l.kind === 'turn' && l.turn === 2))).seq;
  await until(() => r.linesOf('w2').find((l) => l.kind === 'turn_end' && l.turn === 2)); // the new holder's turn has run to its end: the moment by which anything of w1 would have shown
  assert.deepEqual(noneAfter(r.linesOf('w1'), newHolderTurn), []);
  assert.ok(endedBefore(r.linesOf('w1'), r.linesOf('w2'), 2), 'the notice turn had ended before w2 was written the task (the fake logs turn_end)');
  assert.equal(r.linesOf('w1').filter((l) => l.kind === 'turn').length, 2, 'its first turn (cut) and the notice turn, no more');
});
