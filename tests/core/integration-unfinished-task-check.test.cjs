'use strict';
// integration-unfinished-task-check.test.cjs — a task's own acceptance command that did not finish at the merge stays unfinished: an integrate repeat with
// `evaluate: false` runs no task check, and must never turn that head into a checked one (checks_passed true, dependants released, the done wake, mergedOk).
// Real git; the short budget is the tests-only BELAY_TEST_MERGE_BUDGET_MS seam; the command hangs only inside an integration tree, so its hand-back evaluation passes.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const slow = guarded(test);
const { openCore } = core('index.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const IC = require('../../src/core/integration-checks.cjs');

let dir, orch, op, testCtx;
before(async () => {
  testCtx = process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT;
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});
after(async () => {
  delete process.env.BELAY_TEST_MERGE_BUDGET_MS;
  await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir);
  if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx;
});

const hangInIntegration = { argv: [process.execPath, '-e', "if (process.cwd().includes('integrate-test-run')) setTimeout(() => {}, 30000)"], timeout_ms: 600000 };
async function work(repo, file) {
  const t = await orch.task.create({ spec: 'w', acceptance: { commands: [hangInIntegration] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(w.path, file, 'x' + String.fromCharCode(10));
  commit(w.path, `task ${t.id}`);
  const r = await orch.task.evaluate({ task_id: t.id });
  assert.strictEqual(r.state, 'done');
  return r;
}
const factOf = async (id) => (await orch.task.list({})).tasks.find((t) => t.id === id).integration;
function assertNotChecked(fact, why) {
  assert.ok(fact.checks_unfinished && fact.checks_unfinished.length === 1, `${why}: the task's check is still unfinished`);
  assert.notStrictEqual(fact.checks_passed, true, `${why}: not checks_passed`);
  assert.notStrictEqual(fact.passed, true, `${why}: not passed`);
  assert.strictEqual(PW.mergedOk({ integration: fact }), false, `${why}: mergedOk is false, so a dependant is not released`);
}

for (const policyMade of [false, true]) {
  slow(`an evaluate:false repeat never turns a task check that did not finish into a checked head (${policyMade ? 'plan-made' : 'orchestrator-made'} row)`, async () => {
    const repo = makeRepo(dir);
    const a = await work(repo, `${policyMade ? 'p' : 'o'}.txt`);
    process.env.BELAY_TEST_MERGE_BUDGET_MS = '4000';
    const into = 'belay/integrate/test-run';
    const first = await orch.integration.merge({ task_ids: [a.id], into });
    assert.strictEqual(first.passed, null);
    assert.strictEqual(IC.unfinishedOf(first.checks).length, 1, 'the task command did not finish at the merge');
    assertNotChecked(await factOf(a.id), 'after the first merge');
    if (policyMade) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(`${dir}/data/memory.db`);
      try { db.prepare("UPDATE integration SET acted_by = 'policy' WHERE id = ?").run(first.id); } finally { db.close(); }
    }
    const again = await orch.integration.merge({ task_ids: [a.id], into, evaluate: false });
    assert.notStrictEqual(again.passed, true, 'the repeat does not make a checked head');
    assertNotChecked(await factOf(a.id), 'after the evaluate:false repeat');
  });
}
