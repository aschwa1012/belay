'use strict';
require('../helpers/tmp.cjs');
// shutdown-plan-skip.test.cjs — a plan step whose spawn is refused because the adapter is shutting down is skipped, not recorded as an exception.
// The adapter refuses worker starts from the first moment of its own shutdown (the manager's refuseStarts), a moment before the plan executor is
// closed, so a step in flight can meet the refusal. Such a step halts nothing: it is `skipped` with a claim the core reopens, nothing is written
// that the retake cannot take up, no exception wake is derived, and a new executor on the same store (the next session) takes the step and
// finishes it. The REAL core, the REAL run manager over the fake claude executable, the REAL executor; the second session is a second manager.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { makeRepo, guarded } = require('../core/worktree-helpers.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { env, workDone, stepRows, reviewsOf, wakesOf, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);

test('a review whose reviewer spawn is refused for the shutdown is a skipped claim, the review task stands, and the next session spawns the reviewer for it', async () => {
  const e = await env('shutdown-skip-review');
  try {
    const { work } = await workDone(e, { review: { spawn: { agent_type: 'reviewer', worker_id: 'rev-s' } }, ...REST });
    const m1 = e.manager();
    m1.refuseStarts(); // the adapter's shutdown has begun
    const out = await e.exec({ spawnFor: STEPS.spawnFor(m1) }).tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'skipped']]);
    assert.match(stepRows(e)[0].error, /^E_NOT_NOW: the adapter is shutting down/);
    assert.strictEqual(m1._worker('rev-s'), undefined, 'no worker was launched');
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM worker WHERE id = 'rev-s'")[0].n, 0, 'and no worker row written');
    assert.strictEqual(reviewsOf(e, work.id).length, 1, 'the review task stands, unassigned');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'a shutdown is no exception, and halts nothing');

    const m2 = e.manager(); // the next session: a new manager and a new executor on the same store
    const again = await e.exec({ spawnFor: STEPS.spawnFor(m2) }).tick();
    assert.deepStrictEqual(again.steps.map((s) => [s.step, s.outcome]), [['review', 'done']]);
    assert.strictEqual(reviewsOf(e, work.id).length, 1, 'one review task, made once');
    assert.strictEqual(e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq', again.steps[0].row_ref.replace('task:', ''))[0].holder, 'rev-s');
    assert.strictEqual(stepRows(e).length, 1, 'the one claim was reopened, not doubled');
    assert.ok(m2._worker('rev-s'), 'the reviewer is launched by the second session');
  } finally { await e.close(); }
});

test('a build whose builder spawn is refused for the shutdown is a skipped claim, the task stays open and unassigned, and the next session spawns the builder', async () => {
  const e = await env('shutdown-skip-build');
  try {
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, ...REST } });
    await e.op.task.worktreeCreate({ task_id: t.id, repo });
    const m1 = e.manager();
    m1.refuseStarts();
    const out = await e.exec({ spawnFor: STEPS.spawnFor(m1) }).tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['build', 'skipped']]);
    assert.match(stepRows(e)[0].error, /^E_NOT_NOW: the adapter is shutting down/);
    const row = (await e.h.task.list({})).tasks.find((x) => x.id === t.id);
    assert.deepStrictEqual([row.state, row.lease], ['open', null], 'the task is still open and unassigned');
    assert.deepStrictEqual((await wakesOf(e)).filter((w) => w.exception), [], 'no exception wake');

    const m2 = e.manager();
    const again = await e.exec({ spawnFor: STEPS.spawnFor(m2) }).tick();
    assert.deepStrictEqual(again.steps.map((s) => [s.step, s.outcome]), [['build', 'done']]);
    assert.strictEqual(stepRows(e).length, 1, 'the one claim was reopened, not doubled');
    const held = (await e.h.task.list({})).tasks.find((x) => x.id === t.id).lease;
    assert.ok(held && m2._worker(held.holder), 'the task is held by a builder the second session launched');
  } finally { await e.close(); }
});

test('refuseStarts is idempotent and safe before any worker exists, and refuses the next spawn', async () => {
  const e = await env('shutdown-refuse-starts');
  try {
    const m = e.manager();
    m.refuseStarts(); m.refuseStarts();
    await assert.rejects(m.spawn({ substrate: 'claude-code', worktree: e.dir, prompt: 'go', worker_id: 'w-late' }), (err) => err.code === 'E_SHUTDOWN');
    assert.strictEqual(m._worker('w-late'), undefined);
  } finally { await e.close(); }
});
