'use strict';
require('../helpers/tmp.cjs');
// policy-multi-verdicts-hand.test.cjs — a review over several tasks that the orchestrator EVALUATES BY HAND (no trigger) is the plan's review all the way:
// the plan merges its held tasks, a re-judged one that refutes merged work raises its E1 once, and a run driven to the end reads done. REAL core.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const RUN = 'test-run';
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });

// Three works judged by a mixed review the orchestrator evaluates by hand; the plan then merges the held ones (A, C) and fixes B.
async function start(e) {
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await workDone(e, PLAN, { builder: `builder-${i + 1}`, label: `w${i}` })).work.id);
  const rv = await e.worker('rv');
  const R = await e.orch.task.create({ spec: 'review', depends_on: ids, acceptance: { verdict: true } });
  const as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
  const [a, b, c] = ids;
  await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK }, [c]: { verdict: 'holds' } } } });
  const d = await e.orch.task.evaluate({ task_id: R.id, worktree: e.dir }); // by hand: no trigger
  assert.notStrictEqual(d.results.trigger, 'release');
  const x = e.exec();
  const t = await x.tick();
  assert.deepStrictEqual(t.steps.filter((s) => s.step === 'integrate').map((s) => s.task_id).sort(), [a, c].sort(), 'the held works merge');
  return { ids, rv, R, x };
}

test('a hand-evaluated mixed review that refutes merged work on a second judgement raises its E1 once', async () => {
  const e = await env('hand-e1');
  try {
    const { ids: [a, b, c], rv, R, x } = await start(e);
    const as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's2', verdicts: { [a]: { verdict: 'refuted', findings: BLOCK }, [b]: { verdict: 'holds' }, [c]: { verdict: 'holds' } } } });
    await e.orch.task.evaluate({ task_id: R.id, worktree: e.dir });
    let s = await snap(e);
    const e1 = PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 'fix');
    assert.deepStrictEqual(e1.map((w) => w.task_id), [a], 'one E1, for the merged work');
    await x.tick();
    s = await snap(e);
    assert.deepStrictEqual(PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 'fix').map((w) => w.key), e1.map((w) => w.key), 'the same key after another tick');
  } finally { await e.close(); }
});

test('a hand-evaluated mixed review driven to the end reads done', async () => {
  const e = await env('hand-done');
  try {
    const { ids: [a, b, c], rv } = await start(e);
    // B's fix (made by the plan's tick) is done by its builder, reviewed and judged by hand; B and its fix merge.
    let s = await snap(e);
    const fix = s.tasks.find((t) => t.repairs === b);
    assert.ok(fix && fix.lease, 'the plan made and leased the fix');
    write(fix.worktree.path, 'fix.txt', 'f\n'); commit(fix.worktree.path, 'fix');
    const w2 = await e.worker('builder-2');
    await w2.lease.release({ lease_id: fix.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.orch.task.evaluate({ task_id: fix.id, worktree: fix.worktree.path })).state, 'done');
    const R2 = await e.orch.task.create({ spec: 'review the fix', depends_on: [fix.id], acceptance: { verdict: true } });
    const as = await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    assert.strictEqual((await e.orch.task.evaluate({ task_id: R2.id, worktree: fix.worktree.path })).state, 'done');
    assert.strictEqual((await e.orch.integration.merge({ task_ids: [b, fix.id] })).passed, true);
    s = await snap(e);
    assert.deepStrictEqual(PW.derive(s).filter((w) => w.exception === 'E1'), []);
    const done = doneOf(s, PW.derive(s));
    assert.ok(done, 'the first review stays released (it refuted B), settled by the hand evaluation and the later review: the run is done');
  } finally { await e.close(); }
});
