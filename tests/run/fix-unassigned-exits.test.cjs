'use strict';
require('../helpers/tmp.cjs');
// A fix made without a worker: who assigns it. The plan's fix step picks it up only while that step can still be taken; after the step failed, in a plan with no
// fix step, or for a repair made by hand, nothing does, and the refusal, the fix's own line and its work's line all name task_assign, which is then done here.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');

const test = guarded(nodeTest);
const later = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
const restart = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir, stopped_by: null });
async function blocked(e, id) {
  const run = (await e.h.run.get({})).run;
  const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
  const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run });
  return f.blocked.get(id) || null;
}
const NO_STEP = /a fix task no step assigns .*: the orchestrator assigns it \(task_assign\)/;

test('after a failed fix step: the refusal names task_assign, the fix made without a worker stays open, and its lines say so until it is assigned', async () => {
  const e = await M.env({ label: 'fix-unassigned' });
  try {
    const c = await C.SEEDS['E8/done'].run(e);
    await e.poll();
    const builder = (await M.rowOf(e, c.root)).handoff.by;
    await assert.rejects(e.orch.task.fixFromReview({ review_id: c.review, worker_id: builder }), (x) => {
      assert.match(x.message, /name a live worker in this run's tree, or leave worker_id out and task_assign the fix$/);
      assert.doesNotMatch(x.message, /plan/);
      return true;
    });
    await later(); await restart(e, builder);
    const fix = await e.orch.task.fixFromReview({ review_id: c.review }); // "leave worker_id out"
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    const row = await M.rowOf(e, fix.id);
    assert.equal(row.state, 'open'); assert.equal(row.lease, null, 'no step assigns it');
    assert.match((await blocked(e, fix.id)).text, NO_STEP);
    const root = await blocked(e, c.root);
    assert.ok(root.text.includes(`fix ${fix.id} is open with no worker and no step assigns it: task_assign it`), root.text);
    await e.orch.task.assign({ task_id: fix.id, worker_id: builder }); // "...and task_assign the fix"
    assert.equal(M.leaseOf(e, fix.id).holder, builder);
    assert.doesNotMatch(((await blocked(e, c.root)) || { text: '' }).text, /task_assign/);
  } finally { await e.close(); }
});

test('while the plan\'s fix step can still be taken it assigns a fix made without a worker, and the line says a step does', async () => {
  const e = await M.env({ label: 'fix-picked-up', attach: C.SEEDS['E2/done-soft'].attach });
  try {
    const c = await C.SEEDS['E2/done-soft'].run(e);
    await e.poll(); await later();
    const builder = (await M.rowOf(e, c.root)).handoff.by;
    const fix = await e.orch.task.fixFromReview({ review_id: c.review });
    await e.poll();
    assert.match((await blocked(e, fix.id)).text, /the plan's fix step, assigns its builder/);
    for (let i = 0; i < 2; i++) await e.tick();
    assert.equal(M.leaseOf(e, fix.id).holder, builder, 'the plan assigned it');
  } finally { await e.close(); }
});

test('a plan with no fix step: the fix made without a worker is assigned by nobody, and its line names task_assign', async () => {
  const e = await M.env({ label: 'fix-no-step' });
  try {
    const NOFIX = M.without(M.PLAN, 'fix');
    const { task, builder } = await M.workDone(e, 'n', { plan: NOFIX });
    const { review } = await M.reviewed(e, task, 'n', 'refuted');
    await e.tick(); await e.poll(); await later();
    const fix = await e.orch.task.fixFromReview({ review_id: review.id });
    for (let i = 0; i < 2; i++) await e.tick();
    await e.poll();
    assert.equal((await M.rowOf(e, fix.id)).lease, null);
    assert.match((await blocked(e, fix.id)).text, NO_STEP);
    await e.orch.task.assign({ task_id: fix.id, worker_id: builder });
    assert.equal(M.leaseOf(e, fix.id).holder, builder);
  } finally { await e.close(); }
});

test('a repair made by hand after a failed fix_checks step: its line names task_assign until it is assigned', async () => {
  const e = await M.env({ label: 'repair-unassigned' });
  try {
    const c = await C.SEEDS['E8/done-merged'].run(e);
    await e.poll(); await later(); await restart(e, 'build-b');
    const fix = await e.orch.task.create({ spec: 'repair the red merged head', acceptance: M.PASS, repairs: c.root, depends_on: [c.root] });
    await e.poll();
    assert.match((await blocked(e, fix.id)).text, NO_STEP);
    await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
    assert.equal(M.leaseOf(e, fix.id).holder, 'build-b');
  } finally { await e.close(); }
});

// The tool's own words name the next act for a fix made without a worker (the tests above do it: the assign is accepted in every case).
test('the fix_from_review tool text names task_assign for a fix made without worker_id, and promises no assign by the plan', () => {
  const d = require('../../src/mcp/tools-orchestrator.cjs').ORCHESTRATOR.find((t) => t.name === 'fix_from_review').description;
  assert.ok(d.includes('worker_id assigns it; else task_assign it.'), d); // only the punctuation changed here: this clause was true and still is
  assert.ok(d.includes('With follow_up: true (worker_id: ignored), for a held review:'), d); // the follow-up form takes no worker_id (the core test true-remedies.test.cjs makes the call)
  assert.doesNotMatch(d, /the plan does|may stay open/);
});
