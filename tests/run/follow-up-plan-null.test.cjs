'use strict';
require('../helpers/tmp.cjs');
// follow-up-plan-null.test.cjs -- a plan-made follow-up the orchestrator amends to `policy: null` takes no further plan step (no review, no merge); a follow-up that is
// not amended keeps its review exactly as before; an amend back to a plan gives it steps again; and an amend that cannot undo a step already claimed says so.
// Through the real core, git and executor; the rows are the ones the run manager writes.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');

const test = guarded(nodeTest);
const stepsOn = (e, id) => M.stepsOf(e).filter((s) => s.task_id === id).map((s) => [s.step, s.outcome]);

// W merged, its follow-up made by the plan, built and handed in (evaluated done), the plan's review of it not yet taken.
async function handedIn(e) {
  const s = await F.held(e, { cap: 3 });
  await e.tick(); // the work merges
  assert.deepStrictEqual(F.names(await e.tick()), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
  const [f1] = await F.followUps(e);
  await F.handIn(e, f1.id, s.wt, 'f1.txt');
  return { s, f1 };
}

test('a plan-made follow-up amended to null gets no review and no merge from the plan', async () => {
  const e = await M.env({ label: 'fpn-null' });
  try {
    const { f1 } = await handedIn(e);
    const am = await e.orch.task.create({ id: f1.id, amend: true, policy: null });
    assert.strictEqual(am.policy, null);
    assert.strictEqual(am.plan_steps_in_flight, undefined, 'no step was started: nothing to say');
    for (let i = 0; i < 4; i++) await e.tick();
    assert.deepStrictEqual(stepsOn(e, f1.id), [], `the plan took no step on it: ${JSON.stringify(M.stepsOf(e))}`);
    assert.strictEqual(await F.reviewOf(e, f1.id), undefined, 'no review was made');
    assert.notStrictEqual(((await M.rowOf(e, f1.id)).integration || {}).state, 'merged', 'and nothing merged it');
  } finally { await e.close(); }
});

test('a follow-up that is not amended still gets its review and its merge', async () => {
  const e = await M.env({ label: 'fpn-keep' });
  try {
    const { f1 } = await handedIn(e);
    await F.review(e, f1.id, 'holds');
    await F.merge(e, f1.id);
    assert.strictEqual((await M.rowOf(e, f1.id)).integration.state, 'merged');
  } finally { await e.close(); }
});

test('an amend to null and back to a plan gives the follow-up its steps again', async () => {
  const e = await M.env({ label: 'fpn-back' });
  try {
    const { f1 } = await handedIn(e);
    await e.orch.task.create({ id: f1.id, amend: true, policy: null });
    for (let i = 0; i < 2; i++) await e.tick();
    assert.deepStrictEqual(stepsOn(e, f1.id), []);
    await e.orch.task.create({ id: f1.id, amend: true, policy: F.PLAN });
    assert.deepStrictEqual(F.names(await e.tick()).filter((x) => x[0] === 'review'), [['review', 'done']], JSON.stringify(M.stepsOf(e)));
  } finally { await e.close(); }
});

test('an amend to null while a plan step is already claimed on the task says so in its answer', async () => {
  const e = await M.env({ label: 'fpn-flight' });
  try {
    const { f1 } = await handedIn(e);
    const { row } = await e.h.policy.claim({ claimant_pid: process.pid, step: 'review', trigger: { table: 'task', id: f1.id, seq: 9000001 }, task_id: f1.id });
    const am = await e.orch.task.create({ id: f1.id, amend: true, policy: null });
    assert.deepStrictEqual(am.plan_steps_in_flight, [{ seq: row.seq, step: 'review' }]);
    assert.ok(/already started \(review #\d+\)/.test(am.plan_note) && /no further step/.test(am.plan_note), am.plan_note);
    await e.h.policy.finish({ seq: row.seq, outcome: 'skipped', error: 'E_NOT_NOW: probe' });
  } finally { await e.close(); }
});
