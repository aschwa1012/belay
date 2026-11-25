'use strict';
require('../helpers/tmp.cjs');
// policy-revive-named.test.cjs — a build or review step that names a worker belay itself stopped (stopped_by retire or idle_stop) brings it back on its
// session, as a fix round does, and assigns the task: no exception, no new worker. A stop by the operator or the orchestrator, a worker that cannot be
// brought back and a worker that is gone stay exceptions that name the remedy. The REAL core; the restart is a double that writes the row a restart writes.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { deadPid } = require('../core/helpers.cjs');
const { env, workDone, stepRows, reviewsOf, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const stopRow = (e, id, by) => e.orch.worker.write({ id, state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: by });
const revive = (e, calls) => async (id) => { calls.push(id); await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), stopped_by: null }); };
const gone = async () => { throw Object.assign(new Error('no session to resume'), { code: 'E_NOT_FOUND' }); };
const holder = (e, taskId) => e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', taskId)[0].holder;
const spawnNever = () => async () => { throw new Error('a named step must not spawn a worker'); };
const steps = (out) => out.steps.map((s) => [s.step, s.outcome]);

// A build step naming b1, and a review step naming rv (for a work built by builder-1); the named worker lives in a tree of its own.
async function buildCase(e, by) {
  const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
  await e.worker('b1', `${e.dir}/wt-b1`);
  await stopRow(e, 'b1', by);
  return t;
}
async function reviewCase(e, by, builder = 'builder-1') {
  const { work } = await workDone(e, { review: { worker: 'rv' }, ...REST }, { builder });
  await e.worker('rv', `${e.dir}/wt-rv`);
  await stopRow(e, 'rv', by);
  return work;
}

for (const by of ['retire', 'idle_stop']) {
  test(`a build step naming a worker belay stopped (${by}): it is brought back on its session and holds the task, nothing is spawned`, async () => {
    const e = await env(`revive-build-${by}`);
    try {
      const t = await buildCase(e, by);
      const calls = [];
      const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
      assert.deepStrictEqual(steps(out), [['build', 'done']]);
      assert.deepStrictEqual(calls, ['b1'], 'the same worker, restarted once');
      assert.strictEqual(holder(e, t.id), 'b1');
      assert.strictEqual(stepRows(e).filter((s) => s.step === 'restart').length, 1, 'the restart is a plan step of its own, the bound on a restart loop');
    } finally { await e.close(); }
  });

  test(`a review step naming a worker belay stopped (${by}): it is brought back on its session and holds the review, nothing is spawned`, async () => {
    const e = await env(`revive-review-${by}`);
    try {
      const work = await reviewCase(e, by);
      const calls = [];
      const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
      assert.deepStrictEqual(steps(out), [['review', 'done']]);
      assert.deepStrictEqual(calls, ['rv']);
      const [r] = reviewsOf(e, work.id);
      assert.strictEqual(holder(e, r.id), 'rv');
    } finally { await e.close(); }
  });
}

for (const by of ['operator', 'orchestrator']) {
  test(`a worker stopped by the ${by} is not revived by a build or a review step: the exception names the stopper and the remedy`, async () => {
    const e = await env(`revive-declined-${by}`);
    try {
      await buildCase(e, by);
      const calls = [];
      let out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) }).tick();
      assert.deepStrictEqual(steps(out), [['build', 'exception']]);
      assert.match(stepRows(e).find((s) => s.step === 'build').error, new RegExp(`^builder b1 stopped by ${by}; task_assign the task`));
      const work = await reviewCase(e, by);
      out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) }).tick();
      assert.deepStrictEqual(steps(out), [['review', 'exception']]);
      assert.match(stepRows(e).find((s) => s.step === 'review').error, new RegExp(`^reviewer rv stopped by ${by}; lifted by plan amend, or a review;`)); // the work is done: an assign of it is refused, and a failed review step is retaken after an amend
      assert.deepStrictEqual(calls, [], 'nothing was restarted');
      assert.strictEqual(reviewsOf(e, work.id).length, 0, 'no review task was made for a worker that could not take it');
    } finally { await e.close(); }
  });
}

test('a dead worker with no session to resume, and a belay-stopped one whose restart fails, are exceptions that say the restart failed; no review task is written', async () => {
  const e = await env('revive-fails');
  try {
    const work = await reviewCase(e, 'retire');
    let out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: gone, spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['review', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'review').error, /reviewer rv is stopped.*restart: E_NOT_FOUND/);
    assert.strictEqual(reviewsOf(e, work.id).length, 0);
    await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: { build: { worker: 'd1' }, ...REST } });
    await e.worker('d1', `${e.dir}/wt-d1`);
    await e.orch.worker.write({ id: 'd1', state: 'dead', pid: deadPid(), exit_code: 1, death_established_by: 'exit-event' });
    out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: gone, spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['build', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /builder d1 is dead.*restart: E_NOT_FOUND/);
  } finally { await e.close(); }
});

test('a revived worker named as reviewer of work it built is still refused (no self-review)', async () => {
  const e = await env('revive-self-review');
  try {
    const { work } = await workDone(e, { review: { worker: 'builder-1' }, ...REST });
    await stopRow(e, 'builder-1', 'retire');
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['review', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'review').error, /E_SELF_REVIEW.*builder-1 was not restarted/);
    assert.deepStrictEqual(calls, [], 'refused before the worker was woken for it');
    assert.strictEqual(reviewsOf(e, work.id).length, 0, 'no review task was made');
  } finally { await e.close(); }
});

test('a build step for a task with a belay tree of its own, named worker in another tree: refused before the worker is restarted', async () => {
  const e = await env('revive-tree-elsewhere');
  try {
    const t = await e.orch.task.create({ spec: 'write t.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await e.op.task.worktreeCreate({ task_id: t.id, repo: makeRepo(e.dir) });
    await e.worker('b1', `${e.dir}/wt-b1`);
    await stopRow(e, 'b1', 'retire');
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['build', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /E_PRECONDITION.*b1 was not restarted/);
    assert.deepStrictEqual(calls, []);
  } finally { await e.close(); }
});

test('a named worker still starting is never assigned to: the step is retaken once it is up, and nothing is written', async () => {
  const e = await env('revive-starting');
  try {
    const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await e.worker('b1', `${e.dir}/wt-b1`);
    await e.orch.worker.write({ id: 'b1', state: 'starting', pid: process.pid, session_id: 's-b1' });
    const calls = [];
    const x = e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever });
    assert.deepStrictEqual(steps(await x.tick()), [['build', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /^E_NOT_NOW: b1 is starting/);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t.id)[0].n, 0, 'no lease was written for a worker that cannot hear of it');
    await e.orch.worker.write({ id: 'b1', state: 'idle', pid: process.pid, session_id: 's-b1', last_event_at: Date.now() });
    assert.deepStrictEqual(steps(await x.tick()), [['build', 'done']]);
    assert.strictEqual(holder(e, t.id), 'b1');
    assert.deepStrictEqual(calls, []);
  } finally { await e.close(); }
});

test('a revived worker that comes back holding another task: the step queues behind it as behind any busy worker, no exception', async () => {
  const e = await env('revive-busy-after');
  try {
    const t1 = await e.orch.task.create({ spec: 'first', acceptance: PASS });
    const t2 = await e.orch.task.create({ spec: 'second', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
    await e.worker('b1', `${e.dir}/wt-b1`);
    await stopRow(e, 'b1', 'retire');
    const back = async (id) => { await revive(e, [])(id); await e.orch.task.assign({ task_id: t1.id, worker_id: id }); }; // the restart gives back the task the worker held
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: back, spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['build', 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, new RegExp(`^E_NOT_NOW: waiting for builder b1, busy with task ${t1.id}`));
    assert.strictEqual(holder(e, t1.id), 'b1', 'the task it held is still its');
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t2.id)[0].n, 0);
  } finally { await e.close(); }
});

test('the E8 wake for a stop belay does not undo names the stopper and the remedy first, at a 64-character id, inside the wake cap', () => {
  const id = 'w'.repeat(64); // at this length the id does not fit beside the stopper and the remedy, which are kept; a shorter id is shown
  const task = '26e46008-1111-4222-8333-444455556666';
  const w = PW.wakeOf({ exception: 'E8', task_id: task, trigger: { table: 'task', id: task, seq: 6 }, field: 'build', seq: 1, key: 'k', detail: { step: 'build', error: `builder ${id} stopped by orchestrator; task_assign the task; belay does not undo that` } });
  assert.ok(Buffer.byteLength(w.text) <= RE.WAKE_TEXT_MAX, `${Buffer.byteLength(w.text)} bytes`);
  assert.ok(w.text.includes('stopped by orchestrator; task_assign the task'), w.text);
  assert.ok(!w.text.includes(id), 'the 64-character id is dropped, not the remedy');
  const short = PW.wakeOf({ exception: 'E8', task_id: task, trigger: { table: 'task', id: task, seq: 6 }, field: 'build', seq: 1, key: 'k', detail: { step: 'build', error: 'builder b1 stopped by operator; task_assign the task; belay does not undo that' } });
  assert.ok(short.text.includes('stopped by operator; task_assign the task') && short.text.includes('(b1)'), short.text);
});

test('a restart the manager refuses (the old process may still be running) ends the step in the exception with the manager remedy, and assigns nothing', async () => {
  const e = await env('revive-refused-restart');
  try {
    const t = await buildCase(e, 'retire');
    const manual = "pid 4242 may still be running; check it is the worker's process, then end it by hand (belay worker kill b1)";
    const refuse = async () => { throw Object.assign(new Error(`worker b1: restart refused, nothing was launched: pid 4242 may still be running (its exit was not seen after the stop), and a second process for this worker would race it. ${manual}`), { code: 'E_PRECONDITION', detail: { worker_id: 'b1', pid: 4242, old_process_may_be_live: true, manual } }); };
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: refuse, spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['build', 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /restart: E_PRECONDITION: refused, nothing was launched; pid 4242 may still be running.*belay worker kill b1\)/);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t.id)[0].n, 0);
  } finally { await e.close(); }
});

test('the self-review pre-check is the core rule, any lease the worker ever held on the work: rv held it and it moved to builder-1, so rv is refused without a restart', async () => {
  const e = await env('revive-self-moved');
  try {
    const t = await e.orch.task.create({ spec: 'a: write a.txt', acceptance: PASS, policy: { review: { worker: 'rv' }, ...REST } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo: makeRepo(e.dir) })).worktree;
    write(wt.path, 'a.txt', 'a\n'); commit(wt.path, `task ${t.id}`);
    await e.worker('rv', wt.path);
    await e.orch.task.assign({ task_id: t.id, worker_id: 'rv' });
    const b = await e.worker('builder-1', wt.path);
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder-1' }); // the work moves to builder-1
    await b.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: t.id, trigger: 'release' })).state, 'done');
    await stopRow(e, 'rv', 'retire');
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['review', 'exception']]);
    assert.match(stepRows(e).find((x) => x.step === 'review').error, /E_SELF_REVIEW.*rv was not restarted/);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(reviewsOf(e, t.id).length, 0);
  } finally { await e.close(); }
});

test('a worker that built a task that DEPENDS ON the work did not build the work: a retired one is revived for the review, as the core allows it', async () => {
  const e = await env('revive-dependent-builder');
  try {
    const { work } = await workDone(e, { review: { worker: 'rv' }, ...REST });
    const y = await e.orch.task.create({ spec: 'built on the work', acceptance: PASS, depends_on: [work.id] });
    const rv = await e.worker('rv', `${e.dir}/wt-rv`);
    const a = await e.orch.task.assign({ task_id: y.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await stopRow(e, 'rv', 'retire');
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['review', 'done']]);
    assert.deepStrictEqual(calls, ['rv']);
  } finally { await e.close(); }
});

test('the pre-check covers the fixes of the work: a retired worker that wrote a fix of a fix of the work is refused the review without a restart', async () => {
  const e = await env('revive-self-fix');
  try {
    const { work } = await workDone(e, { review: { worker: 'rv' }, ...REST });
    const f = await e.orch.task.create({ spec: 'fix the work', acceptance: PASS, repairs: work.id });
    const ff = await e.orch.task.create({ spec: 'fix the fix', acceptance: PASS, repairs: f.id });
    const rv = await e.worker('rv', `${e.dir}/wt-rv`);
    const a = await e.orch.task.assign({ task_id: ff.id, worker_id: 'rv' }); // rv wrote a fix of a fix of the work
    await rv.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await stopRow(e, 'rv', 'retire');
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls), spawnFor: spawnNever }).tick();
    assert.deepStrictEqual(steps(out), [['review', 'exception']]);
    assert.match(stepRows(e).find((x) => x.step === 'review').error, new RegExp(`E_SELF_REVIEW: worker rv held a lease on ${ff.id}, a fix or follow-on of ${work.id}.*rv was not restarted`));
    assert.deepStrictEqual(calls, [], 'no restart before the refusal');
    assert.strictEqual(reviewsOf(e, work.id).length, 0);
  } finally { await e.close(); }
});
