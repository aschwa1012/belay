'use strict';
require('../helpers/tmp.cjs');
// stand-down-keeps.test.cjs: a worker that holds X and Y loses Y. The turn that reads the notice is asked to end at once, and a second message sends the worker on with
// what it still holds. Real core, run manager and compose, the fake Claude Code executable. Every turn of the fake ends only when its own gate is opened, so the order
// of events is the test's; the bound is shortened with BELAY_INTERRUPT_MS where it has to pass.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { rig, until, RUN } = require('./sd-rig.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');

const GO_ON = /^belay: go on with /;

// w1 is at work (turn 2) on X and Y. Its notice is turn 3.
async function atWork(t, env = {}) {
  const r = await rig(t, { gated: true, FAKE_ANSWER_GATE_ONCE: '1', BELAY_INTERRUPT_MS: '10000', ...env });
  const open = (n) => fs.writeFileSync(`${process.env.FAKE_ANSWER_GATE_FILE}.${n}`, '');
  const X = await r.task('X', 'x.js'), Y = await r.task('Y', 'y.js');
  open(1);
  await r.spawn('w1', X.id);
  const w = r.m._worker('w1');
  await until(() => w.turnEnded);
  await r.compose.assign({ task_id: Y.id, worker_id: 'w1' });
  const rows = async () => { await w.queue; return (await r.core.worker.list({})).workers.filter((x) => x.id === 'w1'); };
  const noticed = (id) => until(() => r.received().some((m) => m.text.includes(`task ${id} was cancelled`) || m.text.includes(`task ${id} is no longer yours`)));
  // The wakes of what happened since `prev`, the worker as the poll had seen it.
  const wakes = async (prev) => RE.enrichWakes(r.core, RUN, diffWorkers({ prev, rows: await rows(), runId: RUN }).events, new Map(), { holdMs: 0, workers: await rows() });
  const seenNow = async () => diffWorkers({ prev: {}, rows: await rows(), runId: RUN }).next;
  const goOns = () => r.received().map((m) => m.text).filter((x) => GO_ON.test(x));
  return { r, w, X, Y, open, noticed, wakes, seenNow, goOns };
}
// `at(message)` runs when the second message is about to be sent, in place of it when it throws.
function beforeGoOn(r, at) {
  const send = r.m.message;
  r.m.message = async (a) => { if (a.sent_on) await at(); return send(a); };
}

test('it reads the notice, ends the turn, and is sent on with its other work; the end of the short turn wakes nobody, the end of the next one does', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, wakes, seenNow, goOns } = await atWork(t);
  const pending = r.compose.cancel({ task_id: Y.id, reason: 'not needed' });
  await noticed(Y.id);
  const prev = await seenNow();
  assert.deepStrictEqual(goOns(), [], 'not before the turn has ended');
  open(3);
  const sd = (await pending).previous_holder;
  assert.deepStrictEqual([sd.how, sd.still_holds, sd.sent_on], ['interrupted', [X.id], [X.id]]);
  await until(() => goOns().length);
  assert.ok(goOns()[0].includes(X.id));
  assert.strictEqual(await r.holder(X.id), 'w1');
  assert.deepStrictEqual(await wakes(prev), []);
  const then = await seenNow();
  open(4);
  await until(() => w.turns === 4);
  assert.deepStrictEqual((await wakes(then)).map((e) => [e.event, e.turn]), [['turn_end', 4]]);
});

test('it does not end the turn: it is stopped, as before, and its other work is named', { timeout: 90000 }, async (t) => {
  const { r, X, Y, goOns } = await atWork(t, { BELAY_INTERRUPT_MS: '300' });
  const sd = (await r.compose.cancel({ task_id: Y.id })).previous_holder;
  assert.deepStrictEqual([sd.how, sd.also_stopped, sd.sent_on, goOns()], ['stopped', [X.id], undefined, []]);
});

test('a pause between the two messages: it is not sent on, and the pause\'s resume names what it holds', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, goOns } = await atWork(t);
  let pause = null;
  beforeGoOn(r, () => { pause = r.m.pause({ worker_id: 'w1', by: 'operator:1' }); return until(() => w.parkRequested); });
  const pending = r.compose.cancel({ task_id: Y.id });
  await noticed(Y.id); open(3);
  const sd = (await pending).previous_holder;
  assert.deepStrictEqual([sd.not_sent_on.tasks, sd.sent_on, goOns()], [[X.id], undefined, []]);
  assert.match(sd.not_sent_on.next, /paused: its resume text names/);
  await pause;
  open(1);
  await r.m.resume({ worker_id: 'w1', by: 'operator:1' });
  await until(() => r.received().some((m) => m.text.includes(`You still hold ${X.id}`) && !/End this turn/.test(m.text)));
});

test('a second move takes the other task too while the notice is read: no message sends the worker on with it, and the turn\'s end wakes', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, wakes, seenNow, goOns } = await atWork(t);
  const first = r.compose.cancel({ task_id: Y.id });
  await noticed(Y.id);
  const prev = await seenNow();
  const second = r.compose.cancel({ task_id: X.id }); // the store has it at once; its notice waits behind the first
  await until(async () => (await r.core.task.get({ task_id: X.id })).state === 'cancelled');
  open(3);
  const sd = (await first).previous_holder;
  assert.deepStrictEqual([sd.how, sd.still_holds, sd.sent_on, sd.not_sent_on], ['interrupted', undefined, undefined, undefined]);
  await until(() => w.turns === 3);
  assert.deepStrictEqual((await wakes(prev)).map((e) => e.turn), [3]);
  await noticed(X.id); open(4);
  assert.strictEqual((await second).previous_holder.how, 'told');
  assert.deepStrictEqual(goOns(), []);
});

test('a task on its way to the worker, whose previous holder has not stood down yet, is not among the work it is told to go on with', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, goOns } = await atWork(t);
  const Z = await r.task('Z', 'z.js');
  w.leaseSet.set('old', { lease_id: 'old', task_id: Z.id, tree: null }); // as a task leaves behind that the worker once held and handed back
  await r.spawn('w0', Z.id); // turn 1, let go by the same gate file
  await until(() => r.m._worker('w0').turnEnded);
  const cancel = r.compose.cancel({ task_id: Y.id });
  await noticed(Y.id);
  const swap = r.compose.assign({ task_id: Z.id, worker_id: 'w1' });
  await noticed(Z.id); // w0 reads its notice (its turn 2) and does not end the turn
  open(3);
  const sd = (await cancel).previous_holder;
  assert.deepStrictEqual([sd.sent_on, sd.not_handed_over.tasks], [[X.id], [Z.id]]);
  await until(() => goOns().length);
  assert.ok(!goOns()[0].includes(Z.id), goOns()[0]);
  assert.strictEqual(r.m._worker('w0').turnEnded, false);
  open(2);
  assert.strictEqual((await swap).delivered.sent, true, 'its own message follows');
});

test('a worker that died and was restarted is sent on with the task whose lease it got back', { timeout: 90000 }, async (t) => {
  const r = await rig(t, { BELAY_INTERRUPT_MS: '10000' });
  const X = await r.task('X', 'x.js'), Y = await r.task('Y', 'y.js');
  await r.spawn('w1', X.id);
  const w = r.m._worker('w1');
  await until(() => w.turnEnded);
  process.kill(w.pid);
  await until(async () => (await r.core.worker.get({ worker_id: 'w1' })).state === 'dead');
  assert.strictEqual(await r.holder(X.id), null, 'the death released the lease');
  await r.m.restart({ worker_id: 'w1' });
  await r.compose.assign({ task_id: Y.id, worker_id: 'w1' });
  const sd = (await r.compose.cancel({ task_id: Y.id })).previous_holder;
  assert.deepStrictEqual([sd.sent_on, sd.not_handed_over], [[X.id], undefined]);
});

test('the worker is stopped between the two messages: the new holder is given the task after that, with the paths left in the tree, and not told that it goes on', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, goOns } = await atWork(t);
  require('node:child_process').execFileSync('git', ['init', '-q'], { cwd: r.wt, windowsHide: true });
  fs.writeFileSync(`${r.wt}/left.txt`, 'x');
  await r.spawn('w2', null, 'wait'); await until(() => r.m._worker('w2').turnEnded);
  let stop = null;
  beforeGoOn(r, () => { stop = r.m.stop({ worker_id: 'w1', by: 'operator' }); return until(() => w.op && w.op.name === 'stop'); });
  const pending = r.compose.assign({ task_id: Y.id, worker_id: 'w2' });
  await noticed(Y.id); open(3);
  const out = await pending, sd = out.previous_holder;
  await stop;
  assert.deepStrictEqual([sd.how, sd.also_stopped, sd.shares_tree, sd.not_sent_on, w.settled, goOns()], ['stopped', [X.id], undefined, undefined, true, []]);
  assert.strictEqual(out.delivered.sent, true);
  const task = (await until(() => r.received().find((m) => /Task: Y/.test(m.text) && /left\.txt/.test(m.text)))).text;
  assert.doesNotMatch(task, /goes on with it|still holds/);
});

test('the second message cannot be sent: the worker stays up, the answer and the CLI say so, and the turn\'s end wakes', { timeout: 90000 }, async (t) => {
  const { r, w, X, Y, open, noticed, wakes, seenNow } = await atWork(t);
  beforeGoOn(r, () => { throw new Error('the pipe broke'); });
  await r.spawn('w2', null, 'wait'); await until(() => r.m._worker('w2').turnEnded);
  const pending = r.compose.assign({ task_id: Y.id, worker_id: 'w2' }); // in the same folder
  await noticed(Y.id);
  const prev = await seenNow();
  open(3);
  const sd = (await pending).previous_holder;
  assert.deepStrictEqual([sd.how, sd.still_holds, sd.not_sent_on.tasks, w.settled], ['interrupted', [X.id], [X.id], false]);
  const told = (await until(() => r.received().find((m) => /still holds/.test(m.text)))).text;
  assert.doesNotMatch(told, /goes on with it/, 'the new holder is not told that the worker goes on');
  assert.match(sd.not_sent_on.reason, /the pipe broke/);
  assert.deepStrictEqual((await wakes(prev)).map((e) => e.turn), [3]);
  const text = require('../../src/cli/cmd-task.cjs').renderText({ assigned: true, task: { id: Y.id, state: 'assigned' }, new_lease: { id: 'L', holder: 'w2', expires_at: 'x' }, previous_holder: sd });
  assert.match(text, /w1 was not told to go on with .*belay message w1/);
  assert.doesNotMatch(text, /it goes on with/);
});
