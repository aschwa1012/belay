'use strict';
require('../helpers/git-env.cjs');
// last-lease.test.cjs — the task view's `last_lease` (who held the newest lease when it is released; `lease` stays null) and task.list's `leased_to`
// filter (the leases one worker has held, with their times), on the real core.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor, sleep } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
const { teardown } = require('../helpers/teardown.cjs');

let dir, orch, w1, w2, operator;
const RUN = 'last-lease-run';

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  for (const id of ['w1', 'w2']) await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now() });
  w1 = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
  w2 = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w2', run_id: RUN }), embed: false });
  operator = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
});

after(async () => {
  await teardown(null, [() => w1 && w1.close(), () => w2 && w2.close(), () => operator && operator.close(), () => orch && orch.shutdownOwner(), () => orch && orch.close(), () => cleanup(dir)]);
});

const mk = (spec, f) => orch.task.create({ spec, files_owned: [f] });

test('a live lease shows no last_lease', async () => {
  const T = await mk('live', 'live.js');
  await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  const v = await orch.task.get({ task_id: T.id });
  assert.ok(v.lease && v.lease.holder === 'w1');
  assert.strictEqual(v.last_lease, undefined);
});

test('after the holder releases it: lease is null, last_lease names the holder and the release time', async () => {
  const T = await mk('rel', 'rel.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  await w1.lease.release({ lease_id: a.new_lease.id, reason: 'done for now' });
  const v = await orch.task.get({ task_id: T.id });
  assert.strictEqual(v.lease, null);
  assert.strictEqual(v.last_lease.id, a.new_lease.id);
  assert.strictEqual(v.last_lease.holder, 'w1');
  assert.strictEqual(v.last_lease.holder_role, 'worker');
  assert.ok(Number.isFinite(v.last_lease.released_at) && Number.isFinite(v.last_lease.granted_at));
});

test('given to another worker and released by it: last_lease is the second holder, not the first', async () => {
  const T = await mk('reassign', 'reassign.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  const b = await orch.task.assign({ task_id: T.id, worker_id: 'w2' });
  assert.notStrictEqual(a.new_lease.id, b.new_lease.id);
  await w2.lease.release({ lease_id: b.new_lease.id });
  const v = await orch.task.get({ task_id: T.id });
  assert.strictEqual(v.lease, null);
  assert.strictEqual(v.last_lease.holder, 'w2');
  assert.strictEqual(v.last_lease.id, b.new_lease.id);
});

test('after a cancel the released lease is the last one', async () => {
  const T = await mk('cancel', 'cancel.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  await orch.task.cancel({ task_id: T.id, reason: 'not needed' });
  const v = await orch.task.get({ task_id: T.id });
  assert.strictEqual(v.state, 'cancelled');
  assert.strictEqual(v.lease, null);
  assert.strictEqual(v.last_lease.id, a.new_lease.id);
  assert.strictEqual(v.last_lease.holder, 'w1');
});

test('an expired lease nobody released is still `lease` (expired: true) and has no last_lease', async () => {
  const T = await mk('expiry', 'expiry.js');
  await orch.task.assign({ task_id: T.id, worker_id: 'w1', ttl_ms: 1 });
  await sleep(30);
  const v = await orch.task.get({ task_id: T.id });
  assert.ok(v.lease && v.lease.expired === true);
  assert.strictEqual(v.last_lease, undefined);
});

test('task.list leased_to: the tasks a worker has held a lease on, with its leases and their times, across two tasks', async () => {
  const A = await mk('list a', 'la.js'), B = await mk('list b', 'lb.js'), C = await mk('list c', 'lc.js');
  const la = await orch.task.assign({ task_id: A.id, worker_id: 'w2' });
  await w2.lease.release({ lease_id: la.new_lease.id });
  const lb = await orch.task.assign({ task_id: B.id, worker_id: 'w2' });
  await orch.task.assign({ task_id: C.id, worker_id: 'w1' });
  const { tasks } = await orch.task.list({ leased_to: 'w2' });
  const mine = tasks.filter((t) => [A.id, B.id, C.id].includes(t.id));
  assert.deepStrictEqual(mine.map((t) => t.id).sort(), [A.id, B.id].sort(), 'not C, which only w1 held');
  const a = mine.find((t) => t.id === A.id), b = mine.find((t) => t.id === B.id);
  assert.deepStrictEqual(a.leases_of_worker.map((l) => l.id), [la.new_lease.id]);
  assert.ok(Number.isFinite(a.leases_of_worker[0].released_at) && Number.isFinite(a.leases_of_worker[0].granted_at));
  assert.strictEqual(b.leases_of_worker[0].id, lb.new_lease.id);
  assert.strictEqual(b.leases_of_worker[0].released_at, null);
  assert.strictEqual(a.last_lease.holder, 'w2');
  assert.strictEqual(b.lease.holder, 'w2');
  const none = await orch.task.list({ leased_to: 'nobody' });
  assert.deepStrictEqual(none.tasks, []);
  const inRun = await orch.task.list({ leased_to: 'w2', run_id: 'some-other-run' });
  assert.deepStrictEqual(inRun.tasks, [], 'the run narrows it');
  await assert.rejects(orch.task.list({ leased_to: 5 }), (e) => e.code === 'E_ARGS');
});

// ---- review round: what `leases_of_worker[].held` says, the worker role, a lone run_id, and one scan per list ----
const entry = async (workerId, taskId) => (await orch.task.list({ leased_to: workerId })).tasks.find((t) => t.id === taskId).leases_of_worker;

test('held: a lease lost to a reassign reads released_at null but held false; the new holder\'s is held', async () => {
  const T = await mk('lost', 'lost.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  const b = await orch.task.assign({ task_id: T.id, worker_id: 'w2' });
  const one = await entry('w1', T.id);
  assert.deepStrictEqual(one.map((l) => [l.id, l.released_at, l.held]), [[a.new_lease.id, null, false]]);
  assert.deepStrictEqual((await entry('w2', T.id)).map((l) => [l.id, l.held]), [[b.new_lease.id, true]]);
});

test('held: a same-worker re-grant after another held it: the first lease is not held, the second is', async () => {
  const T = await mk('regrant', 'regrant.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  await orch.task.assign({ task_id: T.id, worker_id: 'w2' });
  const c = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  assert.deepStrictEqual((await entry('w1', T.id)).map((l) => [l.id, l.held]), [[a.new_lease.id, false], [c.new_lease.id, true]]);
});

test('held: an expired lease and a released lease are not held', async () => {
  const E = await mk('exp', 'exp.js'), R = await mk('rel2', 'rel2.js');
  await orch.task.assign({ task_id: E.id, worker_id: 'w1', ttl_ms: 1 });
  const r = await orch.task.assign({ task_id: R.id, worker_id: 'w1' });
  await w1.lease.release({ lease_id: r.new_lease.id });
  await sleep(30);
  assert.deepStrictEqual((await entry('w1', E.id)).map((l) => l.held), [false]);
  assert.deepStrictEqual((await entry('w1', R.id)).map((l) => [l.held, typeof l.released_at]), [[false, 'number']]);
});

test('held: a lease released because its holder died, and one taken over by the operator, are not held', async () => {
  await orch.worker.write({ id: 'wd', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-wd', last_event_at: Date.now() });
  const D = await mk('dead', 'dead.js'), C = await mk('control', 'control.js');
  const d = await orch.task.assign({ task_id: D.id, worker_id: 'wd' });
  const c = await orch.task.assign({ task_id: C.id, worker_id: 'w1' });
  await orch.worker.write({ id: 'wd', substrate: 'claude-code', pid: process.pid, state: 'dead', session_id: 's-wd' });
  await operator.lease.takeControl({ task_id: C.id });
  const dv = await orch.task.get({ task_id: D.id });
  assert.strictEqual(dv.last_lease.reason, 'holder_dead');
  assert.deepStrictEqual((await entry('wd', D.id)).map((l) => [l.id, l.held]), [[d.new_lease.id, false]]);
  assert.deepStrictEqual((await entry('w1', C.id)).map((l) => [l.id, l.held]), [[c.new_lease.id, false]]);
  assert.strictEqual((await orch.task.get({ task_id: C.id })).lease.holder_role, 'operator');
});

test('a worker\'s task list carries no last_lease and the worker cannot pass leased_to; a lone run_id is ignored as it always was', async () => {
  const T = await mk('wview', 'wview.js');
  const a = await orch.task.assign({ task_id: T.id, worker_id: 'w1' });
  await w1.lease.release({ lease_id: a.new_lease.id });
  assert.ok((await orch.task.get({ task_id: T.id })).last_lease, 'the orchestrator reads it');
  const seen = (await w1.task.list({})).tasks;
  assert.ok(seen.length > 0 && seen.every((t) => !('last_lease' in t)), 'a worker\'s list is what it was');
  assert.ok(!('last_lease' in await w1.task.get({ task_id: T.id })));
  await assert.rejects(w1.task.list({ leased_to: 'w1' }), (e) => e.code === 'E_ROLE');
  const plain = (await orch.task.list({})).tasks.length;
  assert.strictEqual((await orch.task.list({ run_id: 'whatever' })).tasks.length, plain);
});

test('the leased_to list scans the policy-made tasks once, not once per row', async () => {
  const PS = require('../../src/core/policy-stamp.cjs');
  const orig = PS.policyMadeIds; let n = 0;
  PS.policyMadeIds = function (...a) { n += 1; return orig.apply(this, a); };
  try {
    const ts = await Promise.all([1, 2, 3, 4, 5].map((i) => mk('scan' + i, `scan${i}.js`)));
    for (const t of ts) await orch.task.assign({ task_id: t.id, worker_id: 'w2' });
    n = 0;
    const r = await orch.task.list({ leased_to: 'w2' });
    assert.ok(r.tasks.length >= 5);
    assert.strictEqual(n, 1);
  } finally { PS.policyMadeIds = orig; }
});
