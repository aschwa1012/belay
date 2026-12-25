'use strict';
// merge-cancel.test.cjs — the end of a run stops a merge's checks: the merge writes its row with those checks neither passed nor failed, a
// merge still waiting for an evaluation slot merges nothing, and none starts after. Real git, a real check that hangs until it is ended.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { git, makeRepo, write, commit, rejectsCode, guarded } = require('./worktree-helpers.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const slow = guarded(test);
const { openCore } = core('index.cjs');
const MC = core('merge-cancel.cjs');
const EC = core('evaluate-cancel.cjs');
const PS = core('policy-stamp.cjs');

let dir, orch, op;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});
after(async () => {
  await op.close();
  await orch.shutdownOwner();
  await orch.close();
  cleanup(dir);
});

const node = (code) => ({ argv: [process.execPath, '-e', `const fs = require('fs');${code}`] });
async function work(repo, rel) {
  const t = await orch.task.create({ spec: `write ${rel}`, acceptance: { commands: [node('')] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(w.path, rel, 'work\n');
  commit(w.path, `add ${rel}`);
  return orch.task.evaluate({ task_id: t.id });
}
// The owner's end is one-way, so each test puts its own owner back in service.
const reopen = () => { delete orch.owner.mergesEnded; };

slow('the running check is ended, the rest do not start, and the row says so with the merge kept', async () => {
  const repo = makeRepo(dir), a = await work(repo, 'a.txt'), b = await work(repo, 'b.txt');
  const up = path.join(dir, 'up'), never = path.join(dir, 'never');
  const merging = orch.integration.merge({ task_ids: [a.id], checks: [node(`fs.writeFileSync('left.txt', '1'); fs.writeFileSync(${JSON.stringify(up)}, '1'); setTimeout(() => {}, 600000);`), node(`fs.writeFileSync(${JSON.stringify(never)}, '1')`)] });
  await waitFor(() => fs.existsSync(up), { label: 'the first check to run' });
  const end = MC.endAll(orch.owner);
  assert.strictEqual(end.cut, 1);
  await end.done;
  const row = await merging;
  try {
    assert.deepStrictEqual([row.state, row.passed, row.merged.length], ['evaluated', null, 1]);
    assert.deepStrictEqual(row.checks.map((c) => [c.passed, c.not_finished, c.cancelled]), Array(3).fill([null, true, true]), JSON.stringify(row.checks));
    assert.strictEqual(fs.existsSync(never), false);
    assert.strictEqual(git(row.worktree, 'status', '--porcelain'), '', 'what the ended check left is put back');
    const e = await rejectsCode(orch.integration.merge({ task_ids: [b.id] }), 'E_BUSY');
    assert.strictEqual(e.detail.run_ending, true);
  } finally { reopen(); }
});

slow('a merge that waits for an evaluation slot leaves the queue and merges nothing', async () => {
  const repo = makeRepo(dir), a = await work(repo, 'a.txt');
  await op.run.attach({ adapter_pid: process.pid, max_parallel_evaluations: 1 });
  const slot = await EC.acquire(1);
  try {
    const refused = rejectsCode(orch.integration.merge({ task_ids: [a.id] }), 'E_BUSY');
    await waitFor(() => EC.GATE.waiting.length === 1, { label: 'the merge to queue' });
    await MC.endAll(orch.owner).done;
    assert.strictEqual((await refused).detail.run_ending, true);
    reopen();
    let end = null; // the end comes just before the merge asks for its slot
    PS.setHooksForTest({ at: async (point) => { if (point === 'merge.beforeLock') end = MC.endAll(orch.owner); } });
    assert.strictEqual((await rejectsCode(orch.integration.merge({ task_ids: [a.id] }), 'E_BUSY')).detail.run_ending, true);
    await end.done;
    assert.strictEqual(EC.GATE.waiting.length, 0);
    assert.strictEqual((await orch.integration.list({})).integrations.some((r) => r.repo === repo), false);
  } finally { PS.setHooksForTest(null); slot.release(); reopen(); }
});
