'use strict';
require('../helpers/tmp.cjs');
// unlanded-work.test.cjs — task.create says in one line when a new task starts without work the run has merged (src/core/unlanded-work.cjs), and the way it names
// works: the task made that way is built on the merged work. Real core, real git, the real policy executor; no process.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const { core } = require('../core/helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const U = core('unlanded-work.cjs');
const test = guarded(nodeTest);
const BRANCH = `belay/integrate/${M.RUN}`;
const BUILD = { ...M.PLAN, build: { spawn: { agent_type: 'coder' } } };
const CHECK = { commands: [{ argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }] };

// A run with a repository. `merge(id, files)` takes a work through its review and the plan's merge into the run's branch.
async function scene(label, body) {
  const e = await M.env({ label });
  process.env.BELAY_TEST_SEAMS = '1';
  let reads = 0;
  U.seam.git = () => { reads += 1; };
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const merge = async (id, files, acceptance = M.PASS) => {
      const t = await e.orch.task.create({ id, spec: id, acceptance, policy: M.PLAN, worktree: true });
      for (const [f, text] of Object.entries(files)) write(t.worktree.path, f, text);
      commit(t.worktree.path, id);
      assert.strictEqual((await M.handBack(e, `build-${id}`, t, undefined, t.worktree.path)).state, 'done');
      await M.reviewed(e, t, id, 'holds');
      assert.deepStrictEqual((await e.tick()).steps.map((s) => [s.step, s.task_id, s.outcome]), [['integrate', id, 'done']]);
    };
    const make = (id, extra = {}) => e.orch.task.create({ id, spec: id, acceptance: M.PASS, policy: null, ...extra });
    // Runs the plan's build step; -> the tree of the task it built, or null.
    const built = async (id) => {
      const spawnFor = (stepCore) => async (a) => { await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
      await e.exec({ spawnFor }).tick();
      const w = (await M.rowOf(e, id)).worktree;
      return w ? w.path : null;
    };
    await body({ e, repo, merge, make, built, reads: () => reads });
  } finally { U.seam.git = null; U.seam.waitMs = null; delete process.env.BELAY_TEST_SEAMS; await e.close(); }
}
const depOf = (line) => [/"([^"]+)" added to its depends_on and no worktree/.exec(line)[1]];
const refOf = (line) => /worktree: "([^"]+)"/.exec(line)[1];

test('a new task that lacks the run\'s merged work is told so, in the preview too, once for a batch; the way named gives it that work', () => scene('unlanded', async ({ merge, make, built, e, reads }) => {
  assert.strictEqual((await make('early', { worktree: true })).unlanded_notice, undefined);
  assert.strictEqual(reads(), 0, 'nothing is merged: git is not asked');
  await merge('feat', { 'feat.txt': 'f\n' });

  const plain = await make('p1', { policy: BUILD }); // no tree yet: the build step would cut it from the checkout
  assert.match(plain.unlanded_notice, /^This task starts from what the repository has checked out .*merged on belay\/integrate\/test-run \(feat\).*cancel it and create it again, under a new id/);
  const pre = await make('p2', { policy: BUILD, preview: true });
  assert.match(pre.unlanded_notice, /If it builds on that work, create it with "feat" added to its depends_on/);
  await e.orch.task.cancel({ task_id: 'p1' });
  const again = await make('p3', { policy: BUILD, depends_on: depOf(pre.unlanded_notice) });
  assert.strictEqual(again.unlanded_notice, undefined);
  assert.ok(fs.existsSync(`${await built('p3')}/feat.txt`), 'with a plan: built on the merged work');

  const hand = await make('h1', { worktree: true });
  const onIt = await make('h2', { worktree: refOf(hand.unlanded_notice) });
  assert.ok(!fs.existsSync(`${hand.worktree.path}/feat.txt`) && fs.existsSync(`${onIt.worktree.path}/feat.txt`), 'without a plan: a tree of the run\'s branch');
  assert.strictEqual(onIt.unlanded_notice, undefined, 'a named base is on purpose');

  const batch = await e.orch.task.create({ tasks: ['b1', 'b2'].map((id) => ({ id, spec: id, acceptance: M.PASS, policy: null, worktree: true })) });
  assert.match(batch.unlanded_notice, /^b1, b2 start from/);
  assert.ok(batch.tasks.every((t) => t.unlanded_notice === undefined));
}));

test('the line agrees with where the plan cuts the tree: a dependency on the review of merged work gets none, one on a task with no branch does and is kept', () => scene('unlanded-deps', async ({ e, merge, make, built }) => {
  await merge('feat', { 'feat.txt': 'f\n' });
  const review = (await M.rowsOf(e)).find((t) => t.acceptance.verdict === true);
  assert.strictEqual((await make('v1', { policy: BUILD, depends_on: [review.id] })).unlanded_notice, undefined);
  assert.ok(fs.existsSync(`${await built('v1')}/feat.txt`), 'the plan cuts it from the run\'s branch');
  await make('research');
  const NOMERGE = { review: M.PLAN.review, build: BUILD.build };
  for (const policy of [BUILD, NOMERGE]) assert.match((await make('v2', { policy, depends_on: ['research'], preview: true })).unlanded_notice, /"feat" added to its depends_on/);
}));

test('the advice followed on a task with two dependencies of its own: it still waits for both, and is then built on the merged work', () => scene('unlanded-adds', async ({ e, merge, make, built }) => {
  await merge('feat', { 'feat.txt': 'f\n' });
  for (const id of ['read-a', 'read-b']) await make(id);
  const own = ['read-a', 'read-b'];
  const line = (await make('n1', { policy: BUILD, depends_on: own })).unlanded_notice;
  assert.match(line, /cancel it and create it again, under a new id, with "feat" added to its depends_on and no worktree/);
  await e.orch.task.cancel({ task_id: 'n1' });
  const again = await make('n2', { policy: BUILD, depends_on: [...own, ...depOf(line)] });
  assert.strictEqual(again.unlanded_notice, undefined);
  assert.strictEqual(again.start, 'after read-a (done), read-b (done)');
  const done = async (id) => assert.strictEqual((await M.handBack(e, `by-${id}`, { id }, undefined)).state, 'done');
  await done('read-a');
  assert.strictEqual(await built('n2'), null, 'one of its own dependencies is still open');
  await done('read-b');
  assert.ok(fs.existsSync(`${await built('n2')}/feat.txt`));
}));

test('work the user has landed is not missed, by a merge or by a squash with commits of their own after it', () => scene('landed', async ({ repo, merge, make }) => {
  await merge('one', { 'one.txt': '1\n' });
  git(repo, 'merge', '-q', '--squash', BRANCH); commit(repo, 'one, squashed');
  write(repo, 'mine.txt', 'm\n'); commit(repo, 'mine');
  assert.strictEqual((await make('after-squash', { worktree: true })).unlanded_notice, undefined);
  await merge('two', { 'two.txt': '2\n' });
  assert.match((await make('lacks-two', { worktree: true })).unlanded_notice, /without work this run has merged/);
  git(repo, 'merge', '-q', '--no-edit', BRANCH);
  assert.strictEqual((await make('after-merge', { worktree: true })).unlanded_notice, undefined);
}));

test('on a red head the dependency named holds the new task until the failing checks pass', () => scene('unlanded-red', async ({ merge, make, built }) => {
  await merge('bad', { 'bad.txt': 'x\n' });
  await merge('chk', { 'check.cjs': "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n" }, CHECK);
  const line = (await make('r1', { policy: BUILD, preview: true })).unlanded_notice;
  assert.match(line, /once its failing checks pass/);
  assert.match((await make('r2', { policy: BUILD, depends_on: depOf(line) })).start, /^after chk \(merged, checks green\)/);
  assert.strictEqual(await built('r2'), null, 'not built on the red head');
  assert.match((await make('r3', { worktree: true })).unlanded_notice, /worktree: "[^"]+" \(first get the failing checks/);
}));

test('git that fails or does not answer costs the create nothing but the line', () => scene('unlanded-git', async ({ merge, make }) => {
  await merge('feat', { 'feat.txt': 'f\n' });
  U.seam.git = async () => { throw new Error('git is broken'); };
  const a = await make('g1', { worktree: true });
  U.seam.git = () => new Promise(() => {}); U.seam.waitMs = 1;
  const b = await make('g2', { worktree: true });
  assert.deepStrictEqual([a, b].map((t) => [t.state, !!t.worktree.path, t.unlanded_notice]), [['open', true, undefined], ['open', true, undefined]]);
}));
