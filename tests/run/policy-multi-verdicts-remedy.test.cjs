'use strict';
require('../helpers/tmp.cjs');
// policy-multi-verdicts-remedy.test.cjs — the remedy the E1 "refuted after merge" wake names works end to end on the real core: a merged work that a
// re-judged review over several tasks refutes is fixed (fix_from_review with worker_id, leased at once), the fix evaluated and reviewed by the orchestrator's
// own calls, and the work merged with it. The plan takes no step on the halted work meanwhile, and the halt lifts with the new review.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const RUN = 'test-run';
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: (await e.h.policy.list({})).rows, failures: [] });
const statesOf = async (e, ids) => { const ts = await tasksNow(e); return ids.map((id) => ts.find((t) => t.id === id).review.state); };

test('a merged work refuted by a re-judged review is fixed, reviewed and merged by the orchestrator\'s own calls', async () => {
  const e = await env('verdicts-remedy');
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await workDone(e, PLAN, { builder: `builder-${i + 1}`, label: `w${i}` })).work.id);
    const [a, b, c] = ids;
    const rv = await e.worker('rv');
    const R = await e.orch.task.create({ spec: 'review', depends_on: ids, acceptance: { verdict: true } });
    let as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK }, [c]: { verdict: 'holds' } } } });
    await e.h.task.evaluate({ task_id: R.id, worktree: e.dir, trigger: 'release' });
    const x = e.exec();
    await x.tick(); // A and C merge; B is fixed
    as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's2', verdicts: { [a]: { verdict: 'refuted', findings: BLOCK }, [b]: { verdict: 'holds' }, [c]: { verdict: 'holds' } } } });
    await e.h.task.evaluate({ task_id: R.id, worktree: e.dir, trigger: 'release' });
    let s = await snap(e);
    assert.deepStrictEqual(PW.derive(s).filter((w) => w.exception === 'E1' && w.field === 'fix').map((w) => w.task_id), [a], 'one wake, for the merged work');
    // The fix is leased to the work's builder at once; the plan takes no step on the halted work.
    const f = await e.orch.task.fixFromReview({ review_id: R.id, repairs: a, worker_id: 'builder-1' });
    assert.strictEqual(f.assigned.new_lease.holder, 'builder-1');
    const fixT = (await tasksNow(e)).find((t) => t.id === f.id);
    assert.deepStrictEqual((await x.tick()).steps, [], 'nothing is taken while the work is halted');
    write(fixT.worktree.path, 'fix.txt', 'f\n'); commit(fixT.worktree.path, 'fix');
    const w1 = await e.worker('builder-1');
    await w1.lease.release({ lease_id: fixT.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.orch.task.evaluate({ task_id: f.id, worktree: fixT.worktree.path })).state, 'done');
    assert.deepStrictEqual((await x.tick()).steps, [], 'the plan does not review the fix while the work is halted');
    // The orchestrator reviews the fix itself and merges the work with it.
    const R2 = await e.orch.task.create({ spec: 'review the fix', depends_on: [f.id], acceptance: { verdict: true } });
    as = await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    assert.strictEqual((await e.orch.task.evaluate({ task_id: R2.id, worktree: fixT.worktree.path })).state, 'done');
    assert.deepStrictEqual(await statesOf(e, [a, b, c]), ['holds', 'holds', 'holds']);
    s = await snap(e);
    assert.deepStrictEqual(PW.derive(s).filter((w) => w.exception === 'E1'), [], 'the halt lifts with the new review');
    const m = await e.orch.integration.merge({ task_ids: [a, f.id] });
    assert.strictEqual(m.passed, true);
  } finally { await e.close(); }
});
