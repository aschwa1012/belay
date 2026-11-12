'use strict';
// merge-checks-visible-merge.test.cjs — a merge after the orchestrator changed the run's merge checks runs the new list, and its receipt (the integration row's
// checks, marked run_level) names the ones that ran; a merge after the list was cleared runs none of the run's and says so. Real git in throwaway repositories.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const slow = guarded(test);

const { openCore } = core('index.cjs');
let dir, orch, op, testCtx, n = 0, launchCounter;

before(async () => {
  testCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  dir = sandbox();
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  launchCounter = counterFile();
  const first = probe(launchCounter, 'a.txt');
  await op.run.attach({ adapter_pid: process.pid, merge_checks: [first] });
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
});
after(async () => {
  await orch.close(); await op.shutdownOwner(); await op.close();
  cleanup(dir);
  if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx;
});

const counterFile = () => path.join(dir, `counter-${++n}.txt`);
const probe = (counter, rel) => ({ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x\\n'); process.exit(require('fs').existsSync(${JSON.stringify(rel)}) ? 0 : 1)`] });
const ran = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0);
const TRIVIAL = { argv: [process.execPath, '-e', '0'] };

async function work(repo, files) {
  const t = await orch.task.create({ spec: `write ${Object.keys(files).join(', ')}`, acceptance: { commands: [TRIVIAL] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  for (const [rel, text] of Object.entries(files)) write(w.path, rel, text);
  commit(w.path, `task ${t.id}`);
  return orch.task.evaluate({ task_id: t.id });
}

slow('a change before a merge decides what runs on the merged head, and the receipt says which ran; a cleared list runs none and the row shows it', async () => {
  const repo = makeRepo(dir);
  const runId = (await orch.run.get({})).run.id;
  const a = await work(repo, { 'a.txt': 'a\n' });
  const b = await work(repo, { 'b.txt': 'b\n' });
  const old = probe(counterFile(), 'a.txt');
  const freshCounter = counterFile();
  const fresh = probe(freshCounter, 'b.txt');
  await orch.run.setMergeChecks({ merge_checks: [old, fresh], reason: 'replaces the launch list' }); // the launch list is gone (a reason is owed), two new ones stand
  await orch.run.setMergeChecks({ merge_checks: [fresh] }); // dropping the orchestrator's own check owes nothing
  const r = await orch.integration.merge({ task_ids: [a.id, b.id], into: `belay/integrate/${runId}` });
  assert.strictEqual(r.passed, true);
  const runLevel = r.checks.filter((c) => c.run_level);
  assert.deepStrictEqual(runLevel.map((c) => c.argv[2]), [fresh.argv[2]], 'only the list now in force ran, and the receipt names it');
  assert.strictEqual(ran(freshCounter), 1, 'the new check ran once on the merged head');
  assert.strictEqual(ran(launchCounter), 0, 'the list the run launched with did not run: it was replaced before the merge');
  await orch.run.setMergeChecks({ merge_checks: [], reason: 'nothing more to check' });
  const c = await work(repo, { 'c.txt': 'c\n' });
  const r2 = await orch.integration.merge({ task_ids: [c.id], into: `belay/integrate/${runId}` });
  assert.strictEqual(r2.passed, true);
  assert.deepStrictEqual(r2.checks.filter((k) => k.run_level), [], 'a merge with no merge checks ran none of the run\'s, and the row says so by carrying none');
  assert.ok(r2.checks.length > 0, 'the tasks\' own acceptance still re-ran on the merged head: an empty list loosens nothing the orchestrator could not already do');
});
