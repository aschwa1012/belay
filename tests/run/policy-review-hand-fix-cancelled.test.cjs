'use strict';
require('../helpers/tmp.cjs');
// A hand fix with its own plan naming re_review; the plan's re_review step makes the review; the orchestrator
// cancels that review. The plan's claim is finished and nothing retakes it, so the orchestrator must be told (E1 re_review naming the fix), never silence.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, makeRepo } = require('../core/worktree-helpers.cjs');
const test = guarded(nodeTest);
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, REST, PASS } = require('./policy-review-env.cjs');

const PLAN = { review: { worker: 'rv' }, ...REST };
const RUN = 'test-run';
const HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const view = async (e, id) => (await snap(e)).tasks.find((t) => t.id === id);

test('a hand fix whose own plan re_review was cancelled wakes the orchestrator: E1 re_review naming the fix', async () => {
  const e = await env('hfc-cancel');
  try {
    const repo = makeRepo(e.dir); await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const { work: X } = await workDone(e, PLAN, { repo });
    await e.worker('rv');
    const x = e.exec();
    const R1 = (await x.tick()).steps.find((s) => s.step === 'review').row_ref.replace('task:', '');
    const w = await e.worker('rv');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', R1)[0];
    await w.lease.release({ lease_id: lease.id, reason: 'done', result: HOLDS });
    await e.h.task.evaluate({ task_id: R1, worktree: e.dir, trigger: 'release' });
    const F = await e.orch.task.create({ spec: 'hand fix', repairs: X.id, tree_of: X.id, acceptance: PASS, policy: { re_review: 'refuter', integrate: 'on_hold' } });
    const a = await e.orch.task.assign({ task_id: F.id, worker_id: 'builder-1' });
    const wt = (await e.h.task.get({ task_id: F.id })).worktree || ((await e.h.task.get({ task_id: F.id })).task || {}).worktree;
    write(wt.path, 'f.txt', 'f\n'); commit(wt.path, 'hand fix');
    await (await e.worker('builder-1')).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
    assert.ok((await x.tick()).steps.some((s) => s.step === 're_review' && s.outcome === 'done'), 'the plan makes the re-review');
    const RF = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F.id));
    assert.deepStrictEqual(PW.derive(await snap(e)).filter((w) => w.field === 're_review'), [], 'while the plan\'s review is out nothing is told');
    await e.orch.task.cancel({ task_id: RF.id, reason: 'reviewer stood down' });
    const rv = (await view(e, X.id)).review;
    assert.strictEqual(rv.state, 'pending'); assert.strictEqual(rv.unreviewed_fix, F.id);
    const told = PW.derive(await snap(e)).filter((w) => w.exception === 'E1' && w.field === 're_review');
    assert.strictEqual(told.length, 1, 'the claim is finished and nothing retakes it: one E1');
    assert.strictEqual(told[0].trigger.id, F.id);
  } finally { await e.close(); }
});