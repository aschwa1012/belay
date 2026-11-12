'use strict';
require('../helpers/tmp.cjs');
// lease-move.test.cjs — the lease moves of one task are made one after another, the new holder is sent nothing on an answer that went stale, a stand-down acts only on
// a worker that no longer holds the task, a stop that did not stop withholds the task, a spawn onto a holder with no channel is refused before it writes, and a holder
// that keeps other tasks in the same tree is said to. The real core, the real run manager and the real compose over the fake Claude Code (sd-rig.cjs); the fake's turn
// log (starts, ends and the first 160 characters of each message) is the evidence of what ran when.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { rig, until, endedBefore, fwd, held } = require('./sd-rig.cjs');
const PI = require('../../src/run/pid-identity.cjs');

const texts = (r, id) => r.linesOf(id).filter((l) => l.kind === 'turn').map((l) => l.text || '');
const NOTICE = /no longer yours|was cancelled/;
// The old holder's notice turn started and ended, and the end came before the new holder's message with the task was written.
async function noticeEnded(r, oldId, newId, re) {
  await until(() => r.linesOf(newId).find((l) => l.kind === 'turn' && re.test(l.text || ''))); // the fake logs the turn when it reads the message, a moment after the write
  const o = r.linesOf(oldId);
  const n = o.find((l) => l.kind === 'turn' && NOTICE.test(l.text || ''));
  const e = n && o.find((l) => l.kind === 'turn_end' && l.turn === n.turn);
  const s = r.linesOf(newId).find((l) => l.kind === 'turn' && re.test(l.text || ''));
  return !!(n && e && s && e.seq < s.seq); // by line in the fake's log: the order the lines were appended in is the order of events
}
// A kill that cannot prove the process is the worker's: the stop of an unanswering holder is refused and the process stays alive (do-stop.cjs not_stopped / may_be_live).
function refuseKills(r, workerId) {
  const real = PI.killWorker;
  PI.killWorker = async () => ({ tree: null, pidKill: { signalled: false }, identity: null, refused: { refused: 'identity', kind: 'unverifiable', detail: 'the identity could not be proven' } });
  r.atEnd(async () => { PI.killWorker = real; r.open(); await r.m.stop({ worker_id: workerId, mode: 'graceful', timeout_ms: 500 }); });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('two assigns of one task at once are made one after the other: the second holder is stood down only after the first has been sent the task', async (t) => {
  const { r, T } = await held(t);
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  await until(() => r.received().some((x) => /lease moved to w2/.test(x.text)));
  const B = r.compose.assign({ task_id: T.id, worker_id: 'w3' }); // while A's stand-down of w1 is in flight
  // A negative with no event to wait on: B's grant must not land while A's stand-down is still waiting for w1 (the gate is closed, so A cannot finish meanwhile).
  assert.equal(await until(async () => (await r.holder(T.id)) === 'w3', 400).catch(() => false), false, "B's grant did not land while A was in flight");
  r.open();
  const [a, b] = await Promise.all([A, B]);
  assert.equal(a.delivered.sent, true, JSON.stringify(a.delivered));
  assert.equal(b.delivered.sent, true, JSON.stringify(b.delivered));
  assert.equal(b.previous_holder.worker_id, 'w2', 'the second move stood down the holder the first had made');
  await until(() => { const x = texts(r, 'w2'); return x.some((y) => /Task: do T/.test(y)) && x.some((y) => NOTICE.test(y)); }); // the fake logs a turn when it reads the message
  const t2 = texts(r, 'w2');
  const iTask = t2.findIndex((x) => /Task: do T/.test(x)); const iNotice = t2.findIndex((x) => NOTICE.test(x));
  assert.ok(iTask >= 0 && iNotice > iTask, `w2 was sent the task, then told it moved: ${JSON.stringify(t2)}`);
  assert.ok(await noticeEnded(r, 'w2', 'w3', /Task: do T/), 'w2 had read the notice to the end before w3 was written the task');
  assert.equal(texts(r, 'w3').filter((x) => /Task: do T/.test(x)).length, 1);
  assert.equal(await r.holder(T.id), 'w3');
  assert.equal(r.m._worker('w3').taskId, T.id); assert.equal(r.m._worker('w2').taskId, null);
});

test('a lease that moved again while the previous holder stood down is not delivered on the old answer', async (t) => {
  const { r, T } = await held(t);
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  await until(() => r.received().some((x) => /lease moved to w2/.test(x.text)));
  await r.core.task.assign({ task_id: T.id, worker_id: 'w3' }); // behind the adapter: the operator's CLI, or another adapter
  r.open();
  const a = await A;
  assert.equal(a.delivered.sent, false);
  assert.match(a.delivered.reason, /lease moved again.*leased to w3.*task_assign again/);
  assert.equal(texts(r, 'w2').filter((x) => /Task: do T/.test(x)).length, 0, 'w2 was never sent the task');
  assert.equal(r.m._worker('w2').taskId, null, 'its record was not moved onto a task it does not hold');
  assert.equal(await r.holder(T.id), 'w3');
});

test('a task cancelled while the previous holder stood down is not delivered', async (t) => {
  const { r, T } = await held(t);
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  await until(() => r.received().some((x) => /lease moved to w2/.test(x.text)));
  await r.core.task.cancel({ task_id: T.id, reason: 'not needed' });
  r.open();
  const a = await A;
  assert.equal(a.delivered.sent, false);
  assert.match(a.delivered.reason, /cancelled while the previous holder stood down/);
  assert.equal(texts(r, 'w2').filter((x) => /Task: do T/.test(x)).length, 0, 'a worker was not sent a cancelled task');
});

test('a cancel and an assign of one task at once are made one after the other', async (t) => {
  const { r, T } = await held(t);
  const A = r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  await until(() => r.received().some((x) => /lease moved to w2/.test(x.text)));
  const C = r.compose.cancel({ task_id: T.id, reason: 'not needed' });
  r.open();
  const [a, c] = await Promise.all([A, C]);
  assert.equal(a.delivered.sent, true, 'the assign finished first');
  assert.equal(c.previous_holder.worker_id, 'w2', 'the cancel then stood down the holder the assign had made');
  await until(() => { const x = texts(r, 'w2'); return x.some((y) => /Task: do T/.test(y)) && x.some((y) => /was cancelled/.test(y)); });
  const t2 = texts(r, 'w2');
  assert.ok(t2.findIndex((x) => /Task: do T/.test(x)) < t2.findIndex((x) => /was cancelled/.test(x)), JSON.stringify(t2));
  assert.equal((await r.lease(T.id)).state, 'cancelled');
});

test('a stand-down of a worker that still holds the task does nothing and records nothing', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.m._waitTurn('w1', 20000);
  const sent = r.received().length;
  const sd = await r.m.standDown({ worker_id: 'w1', task_id: T.id, kind: 'reassigned', to: 'w9' });
  assert.equal(sd.how, 'holds');
  const sd2 = await r.m.standDown({ worker_id: 'w1', task_id: T.id, kind: 'cancelled', reason: 'x' });
  assert.equal(sd2.how, 'holds');
  assert.equal(r.received().length, sent, 'w1 was told nothing');
  assert.equal(await r.holder(T.id), 'w1');
  assert.equal(r.m._worker('w1').taskId, T.id);
  assert.equal(r.m._worker('w1').lostForced, undefined, 'no loss was recorded for its next relaunch to state');
});

test('a spawn onto a task held by a worker with no channel is refused before anything is written', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.core.worker.write({ id: 'ghost', substrate: 'claude-code', state: 'running', pid: process.pid, worktree: fwd(r.dir), task_id: T.id });
  await r.core.task.assign({ task_id: T.id, worker_id: 'ghost' });
  const before = await r.lease(T.id);
  await assert.rejects(() => r.compose.spawn({ substrate: 'claude-code', worktree: fwd(r.wt), prompt: 'go', worker_id: 'w2', task_id: T.id }), (e) => {
    assert.equal(e.code, 'E_PRECONDITION');
    assert.match(e.message, /held by ghost.*no channel.*Nothing was written.*w2 is free to use.*belay worker kill ghost.*then spawn again/);
    return true;
  });
  assert.deepEqual(await r.lease(T.id), before, 'the lease did not move');
  await assert.rejects(() => r.core.worker.get({ worker_id: 'w2' }), (e) => e.code === 'E_NOT_FOUND', 'no row was written');
  await r.spawn('w2', null, 'wait'); // the id is free
  assert.equal(r.m._worker('w2').state, 'running');
});

test('a spawn whose holder is found unstoppable only after the lease moved states what is true now and a remedy that works', async (t) => {
  const { r, T } = await held(t, { BELAY_INTERRUPT_MS: '300', wedge: true });
  refuseKills(r, 'w1');
  await assert.rejects(() => r.spawn('w9', T.id), (e) => {
    assert.equal(e.code, 'E_PRECONDITION');
    assert.match(e.message, new RegExp(`${T.id} is open, with no lease`), 'the task is open: the abandoned start released the lease it was given');
    assert.match(e.message, /belay worker kill w1.*task_assign.*NEW worker id \(w9 is now a dead row\)/);
    assert.doesNotMatch(e.message, /worker_message|NOT been told/, 'no message to a dead row');
    return true;
  });
  const now = await r.lease(T.id);
  assert.equal(now.state, 'open'); assert.equal(now.holder, undefined, 'what the message says is what the store says');
  assert.equal((await r.core.worker.get({ worker_id: 'w9' })).state, 'dead');
  assert.equal(texts(r, 'w3').length, 1, 'nothing was sent to anyone');
});

test('a stop that did not stop the holder (the kill refused, the process alive) withholds the task', async (t) => {
  const { r, T } = await held(t, { BELAY_INTERRUPT_MS: '300', wedge: true });
  refuseKills(r, 'w1');
  const pid = r.m._worker('w1').pid;
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'failed', JSON.stringify(a.previous_holder));
  assert.match(a.previous_holder.manual, /belay worker kill w1/);
  assert.equal(a.delivered.sent, false);
  assert.match(a.delivered.reason, /may still be writing.*belay worker kill w1.*task_assign for .* to w2 again/);
  assert.equal(texts(r, 'w2').filter((x) => /Task: do T/.test(x)).length, 0);
  assert.ok(alive(pid), 'the process the answer says may still be live is');
});

test('the remedy a withheld delivery names works: after the old holder is gone, task_assign again sends the task and moves the record', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w2', 20000);
  const row = { id: 'ghost', substrate: 'claude-code', pid: process.pid, worktree: fwd(r.dir), task_id: T.id };
  await r.core.worker.write({ ...row, state: 'running' });
  await r.core.task.assign({ task_id: T.id, worker_id: 'ghost' });
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.delivered.sent, false);
  assert.match(a.delivered.reason, /task_assign for \S+ to w2 again/);
  assert.doesNotMatch(a.delivered.reason, /worker_message/);
  assert.equal(r.m._worker('w2').taskId, null);
  await r.core.worker.write({ ...row, state: 'dead' }); // the operator stopped it
  const b = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(b.delivered.sent, true, JSON.stringify(b.delivered));
  assert.equal(r.m._worker('w2').taskId, T.id);
  await until(() => texts(r, 'w2').filter((x) => /Task: do T/.test(x)).length >= 1); // the fake logs the turn when it reads the message
  assert.equal(texts(r, 'w2').filter((x) => /Task: do T/.test(x)).length, 1);
});

test('during a compaction the notice is held: the turn after the compaction is waited for, and only then is the new holder sent the task', async (t) => {
  const r = await rig(t, { FAKE_CTX_START: '500', FAKE_CTX_STEP: '0', FAKE_COMPACT_DELAY_MS: '1200', BELAY_INTERRUPT_MS: '5000' }, { compactAtTokens: 1 });
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait');
  await until(() => { const c = r.m._worker('w2').cp; return c && !c.inflight && c.records.length >= 1; }); // w2's own compaction is over: it takes a message at once
  await r.spawn('w1', T.id);
  await until(() => { const c = r.m._worker('w1').cp; return c && c.inflight; }); // w1 is compacting now
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.equal(a.previous_holder.how, 'told', JSON.stringify(a.previous_holder));
  assert.ok(await noticeEnded(r, 'w1', 'w2', /Task: do T/), 'w1 read the notice, in the turn after its compaction, and that turn ended before w2 was written the task');
});

test('a holder that keeps another task in the same tree: the answer, the notice and the new holder say the tree is shared, and no leftovers are listed', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  await r.m._waitTurn('w1', 20000); await r.m._waitTurn('w2', 20000);
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.deepEqual(a.previous_holder.shares_tree, { path: r.m._worker('w1').worktree, still_holds: [U.id] });
  const full = (re) => r.received().map((x) => x.text).find((x) => re.test(x)); // the fake's turn log keeps 160 characters; the received file has the whole text
  assert.match(full(NOTICE), /w2 works .* too, the directory your other task is in: change only the files of the task you still hold/);
  await until(() => r.received().filter((x) => /Task: do T/.test(x.text)).length >= 2); // w1's own first message names the task too; w2's is the second, once the fake has read it
  const msg = r.received().map((x) => x.text).filter((x) => /Task: do T/.test(x)).pop();
  assert.match(msg, new RegExp(`w1 still works ${U.id} in this directory .* goes on with it`));
  assert.doesNotMatch(msg, /already has uncommitted changes|left in place/, "the other task's paths are not presented as leftovers of the lost task");
});

test('a holder that keeps another task in a different directory shares no tree', async (t) => {
  const r = await rig(t);
  const wt2 = path.join(r.dir, 'wt2'); fs.mkdirSync(wt2, { recursive: true });
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait', wt2);
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  await r.m._waitTurn('w1', 20000); await r.m._waitTurn('w2', 20000);
  const a = await r.compose.assign({ task_id: T.id, worker_id: 'w2' });
  assert.deepEqual(a.previous_holder.still_holds, [U.id]);
  assert.equal(a.previous_holder.shares_tree, undefined);
  const full = (re) => r.received().map((x) => x.text).find((x) => re.test(x));
  assert.doesNotMatch(full(NOTICE), /the directory your other task is in/);
  await until(() => r.received().filter((x) => /Task: do T/.test(x.text)).length >= 2);
  assert.doesNotMatch(r.received().map((x) => x.text).filter((x) => /Task: do T/.test(x)).pop(), /in this directory/);
  await until(() => r.linesOf('w2').find((l) => l.kind === 'turn' && /Task: do T/.test(l.text || '')));
  assert.ok(endedBefore(r.linesOf('w1'), r.linesOf('w2'), /Task: do T/));
});

test('a spawn whose grant went stale during the stand-down is abandoned, sends nothing, and leaves the newer holder its lease', async (t) => {
  const { r, T } = await held(t);
  const S = r.spawn('w9', T.id); // takes the task from w1, which is mid-turn
  await until(() => r.received().some((x) => /lease moved to w9/.test(x.text)));
  await r.core.task.assign({ task_id: T.id, worker_id: 'w3' }); // behind the adapter, while the stand-down waits
  r.open();
  await assert.rejects(S, (e) => {
    assert.equal(e.code, 'E_PRECONDITION');
    assert.match(e.message, /lease moved again.*leased to w3.*NEW worker id \(w9 is now a dead row\)/);
    return true;
  });
  assert.equal(await r.holder(T.id), 'w3', 'the abandoned start did not release the lease of the worker that now holds the task');
  assert.equal((await r.core.worker.get({ worker_id: 'w9' })).state, 'dead');
  assert.equal(r.received().filter((x) => /Task: do T/.test(x.text)).length, 1, "only w1's own first message carries the task: w9 was sent nothing");
});
