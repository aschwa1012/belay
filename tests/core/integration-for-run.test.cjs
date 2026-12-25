'use strict';
// integration-for-run.test.cjs -- a merge the operator makes for a run (integration.merge `for_run`) is the run's merge: its plan can merge after it, its
// end reads the head it left, and it meets the plan's own merge on the branch lock. Only the operator may name a run. Real core, throwaway repositories.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit, rejectsCode, guarded } = require('./worktree-helpers.cjs');

const test = guarded(nodeTest);
const { openCore } = core('index.cjs');
const PS = core('policy-stamp.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const RUN = 'test-run';

let dir, orch, op, h;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  h = orch.harness();
});
after(async () => {
  PS.setHooksForTest(null);
  await op.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

const node = (code) => ({ argv: [process.execPath, '-e', code] });
async function doneTask(repo, file, command = node('0')) {
  const t = await orch.task.create({ spec: `write ${file}`, acceptance: { commands: [command] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(w.path, file, 'x\n');
  commit(w.path, `task ${t.id}`);
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  return t.id;
}
const step = async (id) => h.policyAs((await h.policy.claim({ step: 'integrate', trigger: { table: 'task', id: `review-${id}`, seq: 1 }, task_id: id })).row.seq);

test('for_run is refused from the orchestrator, for an unknown run, and with a branch that is not the run\'s', async () => {
  await rejectsCode(orch.integration.merge({ task_ids: ['x'], for_run: RUN }), 'E_ROLE');
  await rejectsCode(op.integration.merge({ task_ids: ['x'], for_run: 'nobody' }), 'E_NOT_FOUND');
  await rejectsCode(op.integration.merge({ task_ids: ['x'], for_run: RUN, into: 'main' }), 'E_ARGS');
});

test('after a hand merge was the first into the run\'s branch, the plan still merges there; the two never merge at once', async () => {
  const repo = makeRepo(dir);
  const [a, b] = [await doneTask(repo, 'a.txt'), await doneTask(repo, 'b.txt')];
  const plan = await step(b);
  let refused;
  PS.setHooksForTest({ at: async (p, i) => { if (p === 'merge.beforeRecord' && i.policy_step === null) refused = await rejectsCode(plan.integration.merge({ task_ids: [b] }), 'E_BUSY'); } }); // the hand merge holds the branch here
  let hand;
  try { hand = await op.integration.merge({ task_ids: [a], for_run: RUN }); } finally { PS.setHooksForTest(null); }
  assert.strictEqual(refused.detail.running_integration, hand.id, 'the plan reads this as not now, and takes the step again');
  assert.deepStrictEqual([hand.run_id, hand.written_by], [RUN, 'operator']);
  const later = await plan.integration.merge({ task_ids: [b] });
  assert.deepStrictEqual([later.acted_by, later.passed], ['policy', true]);
  assert.match(git(repo, 'ls-tree', '--name-only', later.head_sha), /a\.txt\nb\.txt/);
});

test('a hand merge that leaves the run\'s branch red keeps the run from being called done', async () => {
  const repo = makeRepo(dir);
  const alone = node("const f=require('fs');process.exit(f.existsSync('c.txt')&&f.existsSync('d.txt')?1:0)");
  const [c, d] = [await doneTask(repo, 'c.txt', alone), await doneTask(repo, 'd.txt', alone)];
  await orch.integration.merge({ task_ids: [c] });
  const work = { id: c, seq: 1, run_id: RUN, state: 'done', policy: { integrate: 'on_hold' }, policy_rev: 1, depends_on: [], results: { trigger: 'release', evaluated_at: 1, passed: true }, integration: { state: 'merged', passed: true }, written_at: 1 };
  const done = async () => doneOf({ runId: RUN, tasks: [work], integrations: (await orch.integration.list({})).integrations.filter((i) => i.repo === repo), steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } });
  assert.ok(await done(), 'green: the run is done');
  assert.strictEqual((await op.integration.merge({ task_ids: [d], for_run: RUN })).passed, false);
  assert.strictEqual(await done(), null, 'red: it is not');
});
