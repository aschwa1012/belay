'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// renew-current-lease.test.cjs - a lease that ran out while the host slept is still its holder's while nobody else was given the task,
// and lease.renew says so (the real core, a clock the test moves). Every case that must stay refused is here beside it.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
const { teardown } = require('../helpers/teardown.cjs');
const PS = require('../../src/run/policy-steps-run.cjs');

let dir, orch, w1, w2, operator;
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset; // the host's sleep: every module of this process reads the moved clock
const sleepFor = (ms) => { offset += ms; };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  for (const id of ['w1', 'w2']) await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', mid_turn: 1, session_id: `s-${id}`, last_event_at: Date.now() });
  w1 = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1' }), embed: false });
  w2 = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w2' }), embed: false });
  operator = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
});

after(async () => {
  Date.now = realNow;
  await teardown(null, [
    () => w1 && w1.close(), () => w2 && w2.close(), () => operator && operator.close(),
    () => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir),
  ]);
});

const HOUR = 3600000;
const assign = async (spec, worker = 'w1', ttl_ms = 600000) => {
  const t = await orch.task.create({ spec });
  const a = await orch.task.assign({ task_id: t.id, worker_id: worker, ttl_ms });
  return { task: t, lease: a.new_lease };
};
const view = async (taskId) => (await orch.task.get({ task_id: taskId }));
const refused = (p, code) => assert.rejects(p, (e) => { assert.strictEqual(e.code, code, `${e.code}: ${e.message}`); return true; });

test('a lease that ran out under a host sleep is renewed by its holder: the same lease, current again, and the plan reads the worker as busy', async () => {
  const { task, lease } = await assign('slept past its lease');
  assert.strictEqual((await view(task.id)).lease.expired, false);
  sleepFor(HOUR);
  const gone = await view(task.id);
  assert.strictEqual(gone.lease.expired, true, 'the read says the lease ran out');
  assert.strictEqual(gone.lease.held_through_expiry, true, 'before the renew the core says the lease is still its running holder\'s, so the plan reads the worker as busy');
  const row = await w1.lease.renew({ lease_id: lease.id });
  assert.strictEqual(row.id, lease.id, 'the same lease is restated, no second lease exists');
  assert.ok(row.expires_at > Date.now(), 'its expiry is in the future');
  const back = await view(task.id);
  assert.strictEqual(back.lease.expired, false);
  assert.strictEqual(back.lease.id, lease.id);
  assert.strictEqual(back.state, 'assigned');
  const busy = await PS.availability({ core: orch }, 'w1', 'reviewer');
  assert.match(busy.text, /is busy with task/, 'the plan reads the worker as busy again');
});

test('a lease of a task that was given to another worker while it was expired is not renewed, and the new lease stands alone', async () => {
  const { task, lease } = await assign('moved while expired', 'w1', 1);
  sleepFor(HOUR);
  const moved = (await orch.task.assign({ task_id: task.id, worker_id: 'w2' })).new_lease;
  assert.strictEqual(moved.supersedes, lease.id);
  await assert.rejects(w1.lease.renew({ lease_id: lease.id }), (e) => { assert.strictEqual(e.code, 'E_LEASE_EXPIRED'); assert.strictEqual(e.detail.superseded_by, moved.id); return true; });
  const after = await view(task.id);
  assert.strictEqual(after.lease.id, moved.id);
  assert.strictEqual(after.lease.holder, 'w2');
});

test('a lease the operator took over is not renewed by its old holder', async () => {
  const { task, lease } = await assign('taken over', 'w1', 1);
  sleepFor(HOUR);
  const taken = (await operator.lease.takeControl({ task_id: task.id })).new_lease;
  await refused(w1.lease.renew({ lease_id: lease.id }), 'E_LEASE_EXPIRED');
  assert.strictEqual((await view(task.id)).lease.id, taken.id);
});

test('a cancelled task and a handed-back task are never renewed, expired or not', async () => {
  const c = await assign('cancelled', 'w1', 1);
  sleepFor(HOUR);
  await orch.task.cancel({ task_id: c.task.id, reason: 'not wanted' });
  await refused(w1.lease.renew({ lease_id: c.lease.id }), 'E_LEASE_EXPIRED');
  assert.strictEqual((await view(c.task.id)).state, 'cancelled');
  const h = await assign('handed back', 'w1', 1);
  sleepFor(HOUR);
  await w1.lease.release({ lease_id: h.lease.id, reason: 'done' });
  await refused(w1.lease.renew({ lease_id: h.lease.id }), 'E_LEASE_EXPIRED');
  assert.strictEqual((await view(h.task.id)).lease, null, 'no lease came back');
});

test('only the holder renews an expired lease', async () => {
  const { lease } = await assign('somebody else asks', 'w1', 1);
  sleepFor(HOUR);
  await refused(w2.lease.renew({ lease_id: lease.id }), 'E_NOT_HOLDER');
  await refused(orch.lease.renew({ lease_id: lease.id }), 'E_ROLE');
});

test('a task that is not assigned any more does not get its expired lease back', async () => {
  const { task, lease } = await assign('state moved', 'w1', 1);
  sleepFor(HOUR);
  const R = require('../../src/core/rows.cjs'), store = orch.owner.engine.store;
  R.append(store, 'task', { ...R.current(store, 'task', task.id), state: 'open' }, 'test', Date.now());
  await refused(w1.lease.renew({ lease_id: lease.id }), 'E_LEASE_EXPIRED');
});

test('a take-over and a late renew that cross leave one live lease, whichever lands first', async () => {
  const store = orch.owner.engine.store;
  for (const order of ['renew-first', 'assign-first', 'together']) {
    const { task, lease } = await assign(`race ${order}`, 'w1', 1);
    sleepFor(HOUR);
    const renew = () => w1.lease.renew({ lease_id: lease.id }).then((r) => ({ ok: r }), (e) => ({ err: e }));
    const move = () => orch.task.assign({ task_id: task.id, worker_id: 'w2' }).then((r) => ({ ok: r }), (e) => ({ err: e }));
    let res;
    if (order === 'renew-first') { const a = await renew(); const b = await move(); res = { a, b }; }
    else if (order === 'assign-first') { const b = await move(); const a = await renew(); res = { a, b }; }
    else { const [a, b] = await Promise.all([renew(), move()]); res = { a, b }; }
    // The move is never refused by the renew: it lands (over a live renewed lease or an expired one), and it is the task's one lease at the end.
    assert.ok(res.b.ok, `${order}: the move landed: ${res.b.err && res.b.err.message}`);
    const cur = await view(task.id);
    assert.strictEqual(cur.lease.holder, 'w2', `${order}: the move stands`);
    assert.strictEqual(cur.lease.expired, false);
    const all = store.p('SELECT id, supersedes, released_at, seq FROM lease WHERE task_id = ? ORDER BY seq').all(task.id);
    const latest = new Map(all.map((r) => [r.id, r]));
    const superseded = new Set(all.map((r) => r.supersedes).filter(Boolean));
    const standing = [...latest.values()].filter((r) => r.released_at == null && !superseded.has(r.id));
    assert.deepStrictEqual(standing.map((r) => r.id), [cur.lease.id], `${order}: exactly one unreleased lease that nothing superseded`);
    // A renew that lost the race was refused as superseded; one that won was superseded by the move. Either way the old lease no longer renews.
    if (res.a.err) assert.strictEqual(res.a.err.code, 'E_LEASE_EXPIRED', order);
    await refused(w1.lease.renew({ lease_id: lease.id }), 'E_LEASE_EXPIRED');
  }
});
