'use strict';
// integration-plan-merge-budget.test.cjs: a merge the plan makes (the harness view's policyAs) runs its commands for the sum of their own
// timeouts instead of being cut at the call's shared budget, and its client call waits longer than its cap. The shared budget is shortened by
// the tests-only BELAY_TEST_MERGE_BUDGET_MS seam (it applies to the orchestrator's merge only). Real core, real git.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');

const test = guarded(nodeTest);
const { openCore } = core('index.cjs');
const CL = core('call-limits.cjs');

let dir, orch, op, h, testCtx;
const TRIVIAL = { argv: [process.execPath, '-e', '0'] };
const sleeper = (tag, ms) => ({ argv: [process.execPath, '-e', `/* ${tag} */ setTimeout(() => {}, ${ms})`], timeout_ms: 20000 });

before(async () => {
  testCtx = process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT;
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  h = orch.harness();
});
after(async () => {
  delete process.env.BELAY_TEST_MERGE_BUDGET_MS;
  await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir);
  if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx;
});

async function work(file) {
  const repo = makeRepo(dir);
  const t = await orch.task.create({ spec: 'w', acceptance: { commands: [TRIVIAL] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(w.path, file, `${file}\n`);
  commit(w.path, `task ${t.id}`);
  return orch.task.evaluate({ task_id: t.id });
}
// The merge a policy step makes: a claim on the task, then the call over the harness view that names it.
async function planMerge(t) {
  const seq = (await h.policy.claim({ step: 'integrate', trigger: { table: 'task', id: t.id, seq: (await orch.task.get({ task_id: t.id })).seq }, task_id: t.id })).row.seq;
  return h.policyAs(seq).integration.merge({ task_ids: [t.id] });
}

test('a plan merge whose commands add up past the shared budget runs them all and the head is checked; the orchestrator\'s is cut', async () => {
  await op.run.attach({ adapter_pid: process.pid, merge_checks: [sleeper('a', 700), sleeper('b', 700), sleeper('c', 700)] });
  process.env.BELAY_TEST_MERGE_BUDGET_MS = '1500';
  try {
    const cut = await orch.integration.merge({ task_ids: [(await work('a.txt')).id], into: 'belay/integrate/test-run', evaluate: false });
    assert.strictEqual(cut.passed, null, 'the orchestrator\'s merge is cut at the shared budget: not checked');
    const fit = await planMerge(await work('b.txt'));
    assert.deepStrictEqual(fit.checks.map((c) => c.passed), [true, true, true, true], 'the three run checks and the task\'s own command all ran');
    assert.strictEqual(fit.passed, true);
  } finally { delete process.env.BELAY_TEST_MERGE_BUDGET_MS; await op.run.attach({ adapter_pid: process.pid, merge_checks: null }); }
});

test('the client waits longer than a plan merge\'s cap; an orchestrator\'s merge keeps the old wait', () => {
  const plan = { caller: { channel: 'harness', role: 'orchestrator', policy_step: 3 } };
  assert.strictEqual(CL.writeTimeoutFor('integration.merge', plan), CL.PLAN_MERGE_TIMEOUT_MS);
  assert.ok(CL.PLAN_MERGE_TIMEOUT_MS > CL.PLAN_MERGE_CAP_MS);
  assert.strictEqual(CL.writeTimeoutFor('integration.merge', { caller: { role: 'orchestrator' } }), CL.EVALUATE_TIMEOUT_MS);
});
