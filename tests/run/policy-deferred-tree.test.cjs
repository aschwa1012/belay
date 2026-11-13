'use strict';
require('../helpers/tmp.cjs');
// policy-deferred-tree.test.cjs — a batch task_create that had no time for every tree writes the rest without one, and the plan's build step makes
// it. Real core, real git, the real policy executor: the deferred task ends as a task whose tree was made in the call (same branch, same base, same
// files and checks) and takes the same road to a merge: build, review, hand-back evaluated, merge, the merged head re-checked.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const { core } = require('../core/helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const BATCH = core('methods-task-batch.cjs');
const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
const CHECKS = [{ argv: [process.execPath, '-e', 'process.exit(0)'] }];

test('a deferred task is built into the tree the call would have made, then reviewed, merged and the merged head re-checked', async () => {
  process.env.BELAY_TEST_SEAMS = '1';
  const e = await M.env({ label: 'deferred-tree' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo }); // the run's repository, as belay run records it
    await e.orch.run.setMergeChecks({ merge_checks: CHECKS });
    let t = 0;
    BATCH.seam.now = () => (t += 30000); // each look at the clock costs 30 s: the first tree fits the call, the second does not
    BATCH.seam.budgetMs = 100000;
    let out;
    try {
      out = await e.orch.task.create({ tasks: ['dt-a', 'dt-b'].map((id) => ({ id, spec: `write ${id}.txt`, acceptance: M.PASS, files_owned: [`${id}.txt`], policy: PLAN, worktree: true })) });
    } finally { BATCH.seam.now = null; BATCH.seam.budgetMs = null; }
    const [a, b] = out.tasks;
    assert.ok(a.worktree && a.worktree.path, 'the first task got its tree in the call');
    assert.ok(!b.worktree, 'the second had no time for one');
    assert.match(b.plan_notice, /^no tree was made for dt-b in this call \(1 of the 2 trees asked for fit its time\); belay makes belay\/dt-b's tree when its build starts, cut from the repository's head as it is then \(the run's integration branch when the task depends on merged work\)$/);
    assert.strictEqual(a.plan_notice, undefined);
    assert.ok(!(await e.h.task.get({ task_id: 'dt-b' })).worktree, 'and the row says none');

    // The build step makes it: the same branch name, the same base, the same files and checks.
    const spawned = [];
    const spawnFor = (stepCore) => async (args) => { spawned.push(args); await e.worker(args.worker_id, args.worktree); await stepCore.task.assign({ task_id: args.task_id, worker_id: args.worker_id }); return { id: args.worker_id }; };
    const x = e.exec({ spawnFor });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.task_id, s.outcome]), [['build', 'dt-a', 'done'], ['build', 'dt-b', 'done']]);
    const rowB = await e.h.task.get({ task_id: 'dt-b' }), rowA = await e.h.task.get({ task_id: 'dt-a' });
    assert.strictEqual(rowB.worktree.branch, 'belay/dt-b');
    assert.strictEqual(rowB.worktree.branch, rowA.worktree.branch.replace('dt-a', 'dt-b'));
    assert.strictEqual(rowB.worktree.base_sha, rowA.worktree.base_sha, 'cut from the same commit');
    assert.strictEqual(rowB.worktree.base_ref, rowA.worktree.base_ref);
    assert.deepStrictEqual([rowB.files_owned, rowB.acceptance], [['dt-b.txt'], M.PASS]);
    assert.strictEqual(spawned.find((s) => s.task_id === 'dt-b').worktree, rowB.worktree.path, 'the coder is spawned in it');

    // The road to the merge is the one a task with a tree takes.
    const wt = rowB.worktree.path;
    write(wt, 'dt-b.txt', 'b\n'); commit(wt, 'task dt-b');
    const coder = spawned.find((s) => s.task_id === 'dt-b').worker_id;
    const lease = M.leaseOf(e, 'dt-b');
    await (await e.worker(coder)).lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'belay/dt-b', head: git(wt, 'rev-parse', 'HEAD') } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: 'dt-b', trigger: 'release' })).state, 'done', 'the hand-back is evaluated');
    await e.worker('rv', wt);
    await x.tick(); // the review goes to rv, a worker that is not the builder
    const rl = e.raw("SELECT l.id, l.task_id FROM lease l JOIN task t ON t.id = l.task_id WHERE l.holder = 'rv' ORDER BY l.seq DESC LIMIT 1")[0];
    assert.notStrictEqual(rl.task_id, 'dt-b');
    await (await e.worker('rv')).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
    await e.h.task.evaluate({ task_id: rl.task_id, worktree: wt, trigger: 'release' });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.task_id, s.outcome]), [['integrate', 'dt-b', 'done']]);
    const merged = (await M.rowOf(e, 'dt-b')).integration;
    assert.strictEqual(merged.state, 'merged');
    assert.strictEqual(merged.passed, true, 'the merged head was checked');
    assert.strictEqual(merged.checks_passed, true, 'the run merge checks passed on the merged head');
  } finally { delete process.env.BELAY_TEST_SEAMS; await e.close(); }
});
