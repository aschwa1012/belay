'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// background-gone-task.test.cjs — a background task that has left the substrate's own task list is not running and nothing is left to
// wait for: stopTasks returns once the stop is answered (not after the bound) and reports the task as gone, not as its stale `running`.
const test = require('node:test');
const assert = require('node:assert');
const BG = require('../../src/run/background.cjs');

function worker(status) {
  return {
    bgTasks: new Map([['x', { task_id: 'x', description: null, status, started_at: 1 }]]),
    bgTaskWaiters: new Map(), controlWaiters: new Map(),
    child: { stdin: { destroyed: false, writableEnded: false, write() { /* the request */ } } },
  };
}

// The stop is answered while its bound (5 s) is still far off; a wait that ignored the drop would only return at the bound, and the
// race below names that as the failure within seconds.
const HUNG = Symbol('hung');
const answeredOrHung = (p) => Promise.race([p, new Promise((res) => { const t = setTimeout(() => res(HUNG), 1500); if (t.unref) t.unref(); })]);

test('stopping a background task already gone from the substrate list answers because the task left the list', async () => {
  const w = worker('running');
  const p = BG.stopTasks(w, { boundMs: 5000 });
  const [reqId, resolve] = [...w.controlWaiters][0];
  assert.ok(reqId.startsWith('belay-stop-task-'));
  BG.noteBgTask(w, { op: 'list', tasks: [], at: 2 }); // background_tasks_changed dropped it
  resolve({ subtype: 'success' });
  const r = await answeredOrHung(p);
  assert.notEqual(r, HUNG, 'the stop kept waiting for a task that had already left the list');
  assert.equal(r[0].response_subtype, 'success');
  assert.equal(r[0].status_after, 'gone');
  assert.equal(w.bgTaskWaiters.size, 0, 'no waiter is left registered');
});

test('a task gone from the list is reported gone, and one that turned terminal keeps its status', async () => {
  const w = worker('running');
  const p = BG.stopTasks(w, { boundMs: 5000 });
  const [, resolve] = [...w.controlWaiters][0];
  w.bgTasks.delete('x');
  resolve({ subtype: 'success' });
  assert.equal((await answeredOrHung(p))[0].status_after, 'gone');

  const w2 = worker('running');
  const p2 = BG.stopTasks(w2, { boundMs: 5000 });
  const [, resolve2] = [...w2.controlWaiters][0];
  BG.noteBgTask(w2, { op: 'status', task_id: 'x', status: 'killed', at: 3 });
  resolve2({ subtype: 'success' });
  assert.equal((await answeredOrHung(p2))[0].status_after, 'killed');
});

test('a task that turned terminal and then left the list keeps the terminal status it was seen with', async () => {
  const w = worker('running');
  const p = BG.stopTasks(w, { boundMs: 5000 });
  const [, resolve] = [...w.controlWaiters][0];
  BG.noteBgTask(w, { op: 'status', task_id: 'x', status: 'killed', at: 3 });
  BG.noteBgTask(w, { op: 'list', tasks: [], at: 4 });
  resolve({ subtype: 'success' });
  assert.equal((await answeredOrHung(p))[0].status_after, 'killed');
});
