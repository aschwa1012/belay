'use strict';
require('../helpers/tmp.cjs');
// backstop-worst.test.cjs — the four worst silences of the time-based stall check (stall-quiet.cjs, stall-wake.cjs timed), each through the injected clock
// (no sleep, no timer), with the tasks a real core wrote and the real derive:
//   W1 an escalation hand-back whose task then goes done and is halted, its one wake gone, an open task depending on it;
//   W2 a task assigned to a worker that was stopped, is parked, or sits between turns having never released;
//   W3 a released task whose evaluation never lands (nothing recorded as running);
//   W4 a step that is due and that the executor does not take, for longer than the threshold.
// W1 is closed already (haltedOf, the fix run's reminder); the other three read as "moving" at the base and stayed silent.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const test = guarded(nodeTest);
const THRESHOLD = 120000;
const GRACE = 61000; // past the short start grace of an evaluation
const clock = (t0 = Date.now()) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const worker = (id, over = {}) => ({ id, run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true, ...over });
const ESC = { kind: 'scope', reason: 'I changed b.txt, outside files_owned' };
const snapNow = async (e) => { await e.poll(); return e.watcher.snapshot(); };
// polls once, lets `wait` ms pass, polls again, then lets the threshold pass and polls: -> the wakes of the last poll
async function stallFor(e, ws, wait = 0) {
  const c = clock(), w = createStallWatcher({ core: {}, runId: M.RUN, now: c.now, reminders: false }), seen = new Map();
  w.poll(seen, await snapNow(e), ws);
  if (wait) { c.tick(wait); w.poll(seen, await snapNow(e), ws); }
  c.tick(THRESHOLD - 1);
  assert.deepStrictEqual(w.poll(seen, await snapNow(e), ws), [], 'one ms short of the threshold');
  c.tick(1);
  const out = w.poll(seen, await snapNow(e), ws);
  c.tick(10 * THRESHOLD);
  assert.deepStrictEqual(w.poll(seen, await snapNow(e), ws), [], 'unchanged: no second wake');
  return out;
}

test('W1 (closed already): an escalation, then done, its wake gone, with an open dependent: the time wake names the halted task, once', async () => {
  const e = await M.env({ label: 'worst-w1' });
  try {
    const t = await e.orch.task.create({ spec: 'w1 work', acceptance: M.PASS, policy: M.PLAN });
    const row = await M.handBack(e, 'build-a', t, { branch: 'b', head: 'h', escalate: ESC });
    assert.strictEqual(row.state, 'done');
    const d = await e.orch.task.create({ spec: 'depends on it', depends_on: [t.id], policy: M.PLAN });
    await e.poll(); // the escalation's own wake is consumed here: it is the wake that is gone
    const out = await stallFor(e, [worker('build-a')]);
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.ok(out[0].text.includes(t.id) && /escalation, done/.test(out[0].text), out[0].text);
    assert.ok(!out[0].task_ids.includes(d.id), 'the dependent is covered by the one halt');
  } finally { await e.close(); }
});

test('W2: a task assigned to a worker that was stopped, is parked or sits between turns, never released: a wake saying the cause is unknown', async () => {
  const e = await M.env({ label: 'worst-w2' });
  try {
    const t = await e.orch.task.create({ spec: 'w2 work', acceptance: M.PASS });
    await e.worker('build-a');
    await e.orch.task.assign({ task_id: t.id, worker_id: 'build-a' });
    const holders = {
      stopped: worker('build-a', { state: 'stopped', pid_alive: false, mid_turn: 0 }),
      parked: worker('build-a', { state: 'parked', pid_alive: false, mid_turn: 0 }),
      'between turns': worker('build-a', { state: 'running', mid_turn: 0 }),
    };
    for (const [name, w] of Object.entries(holders)) {
      const out = await stallFor(e, [w]);
      assert.strictEqual(out.length, 1, `${name}: ${JSON.stringify(out)}`);
      assert.ok(out[0].text.includes(t.id), `${name}: ${out[0].text}`);
      assert.match(out[0].text, /cause unknown/, name);
      assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
    }
  } finally { await e.close(); }
});

test('W3: a released task whose evaluation never lands, with nothing recorded as running: a wake once the start grace has passed', async () => {
  const e = await M.env({ label: 'worst-w3' });
  try {
    const t = await e.orch.task.create({ spec: 'w3 work', acceptance: M.PASS });
    const w = await e.worker('build-a');
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'build-a' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } }); // never evaluated
    const row = (await M.rowsOf(e)).find((x) => x.id === t.id);
    assert.strictEqual(row.state, 'released');
    assert.ok(!row.results, 'no evaluation result');
    const out = await stallFor(e, [worker('build-a')], GRACE);
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.ok(out[0].text.includes(t.id), out[0].text);
    assert.match(out[0].text, /cause unknown/);
  } finally { await e.close(); }
});

test('W4: a step is due and the executor never takes it (not armed, its pass failing each tick): a wake naming the step', async () => {
  const e = await M.env({ label: 'worst-w4' });
  try {
    const { task } = await M.workDone(e, 'w4'); // under a plan with a review: the review step is due; the executor is never ticked
    const snap = await snapNow(e);
    assert.ok(require('../../src/run/policy-exec.cjs').due({ ...snap, runId: M.RUN }).some((c) => c.task_id === task.id), 'a step is due for the work');
    const out = await stallFor(e, [worker('build-a')]);
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.ok(out[0].text.includes(task.id), out[0].text);
    assert.match(out[0].text, /due, not taken/);
  } finally { await e.close(); }
});
