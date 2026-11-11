'use strict';
// task-holds-ordered.test.cjs — a task that depends on another, directly or through others, may own the same paths when it is
// created: it cannot be assigned until that one is done, and a done task holds nothing. Unordered tasks in one tree still refuse
// each other, and the check at the moment of work (assign, take-control) stays strict. Throwaway repositories only.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
let dir, orch, repo;

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const worker = (id, worktree) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, worktree });
const ACC = { files_within_owned: true };

test('the three-task plan is accepted in one call, and the dependents share paths with the task they follow', async () => {
  const files = ['src/mcp', 'src/run', 'tests/mcp', 'tests/run'];
  const out = await orch.task.create({ tasks: [
    { id: 'pause-tools', worktree: true, spec: 'tools', acceptance: ACC, files_owned: files },
    { id: 'message-midturn', spec: 'mid', acceptance: ACC, depends_on: ['pause-tools'], files_owned: files },
    { id: 'pause-docs', spec: 'docs', acceptance: ACC, depends_on: ['pause-tools', 'message-midturn'], files_owned: [...files, 'src/run/prompts'] },
  ] });
  const list = out.tasks || out;
  assert.deepStrictEqual(list.map((t) => t.id), ['pause-tools', 'message-midturn', 'pause-docs']);
  for (const id of ['pause-tools', 'message-midturn', 'pause-docs']) assert.strictEqual((await orch.task.get({ task_id: id })).id, id);
});

test('a transitive dependent is ordered too; an unordered task and a sibling dependent are still refused', async () => {
  await orch.task.create({ id: 'o-a', spec: 'a', acceptance: ACC, files_owned: ['ord/x'] });
  await orch.task.create({ id: 'o-b', spec: 'b', acceptance: ACC, depends_on: ['o-a'], files_owned: ['ord/x'] });
  await orch.task.create({ id: 'o-c', spec: 'c', acceptance: ACC, depends_on: ['o-b'], files_owned: ['ord/x'] }); // through o-b, to o-a
  const e1 = await rejectsCode(orch.task.create({ id: 'o-free', spec: 'free', acceptance: ACC, files_owned: ['ord/x'] }), 'E_FILES_OVERLAP');
  assert.ok(['o-a', 'o-b', 'o-c'].includes(e1.detail.other_task_id));
  // Siblings: o-d and o-e both follow o-a, so they can be worked together, and the second is refused (against o-d, not o-a).
  await orch.task.create({ id: 'o-d', spec: 'd', acceptance: ACC, depends_on: ['o-a'], files_owned: ['ord/y'] });
  const e2 = await rejectsCode(orch.task.create({ id: 'o-e', spec: 'e', acceptance: ACC, depends_on: ['o-a'], files_owned: ['ord/y'] }), 'E_FILES_OVERLAP');
  assert.strictEqual(e2.detail.other_task_id, 'o-d');
});

test('the check at the moment of work stays strict: taking over a dependent while its dependency is held in the shared tree is refused, with no early-tree advice', async () => {
  await orch.task.create({ id: 's-a', spec: 'a', acceptance: ACC, files_owned: ['strict/f'] });
  await orch.task.create({ id: 's-b', spec: 'b', acceptance: ACC, depends_on: ['s-a'], files_owned: ['strict/f'] });
  await worker('w-strict', repo);
  // The dependent s-b is idle (no lease), so it does not refuse its dependency s-a.
  const ga = await orch.task.assign({ task_id: 's-a', worker_id: 'w-strict' });
  assert.strictEqual(ga.task.state, 'assigned');
  await worker('w-strict-2', repo);
  await rejectsCode(orch.task.assign({ task_id: 's-b', worker_id: 'w-strict-2' }), 'E_DEPENDENCY_OPEN'); // by hand, while s-a is still worked
  const op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  try {
    const e = await rejectsCode(op.lease.takeControl({ task_id: 's-b' }), 'E_FILES_OVERLAP');
    assert.strictEqual(e.detail.other_task_id, 's-a');
    assert.doesNotMatch(e.message, /s-b its own worktree/, 'a dependent is not told to cut a tree before its dependency has landed');
    assert.match(e.message, /s-a/);
  } finally { await op.close(); }
});

test('the plan path: a dependent with no tree gets its own once its dependency is done, and the two own the same paths', async () => {
  await orch.task.create({ id: 'p-a', worktree: true, spec: 'a', acceptance: ACC, files_owned: ['plan/f'] });
  await orch.task.create({ id: 'p-b', spec: 'b', acceptance: ACC, depends_on: ['p-a'], files_owned: ['plan/f'] });
  const pa = (await orch.task.get({ task_id: 'p-a' })).worktree.path;
  write(pa, 'plan/f', 'a\n');
  commit(pa, 'a');
  assert.strictEqual((await orch.task.evaluate({ task_id: 'p-a' })).state, 'done');
  const made = await orch.task.worktreeCreate({ task_id: 'p-b' });
  await worker('w-plan', made.worktree.path);
  const got = await orch.task.assign({ task_id: 'p-b', worker_id: 'w-plan' });
  assert.strictEqual(got.task.state, 'assigned');
});

test('the hint for an idle holder says only what is true: no dependencies, no "waits for its dependencies"', async () => {
  await orch.task.create({ id: 'n5-h', worktree: true, spec: 'h', acceptance: ACC, files_owned: ['n5/f'] });
  const e = await rejectsCode(orch.task.create({ id: 'n5-a', tree_of: 'n5-h', spec: 'a', acceptance: ACC, files_owned: ['n5/f'] }), 'E_FILES_OVERLAP');
  assert.match(e.message, /task n5-h has not started and owns these paths in this tree; give/);
  assert.doesNotMatch(e.message, /waits for its dependencies/);
});

test('the long-paths setting is part of the read-only git prefix the citation reader uses', () => {
  const { PRE } = require('../../src/core/git-safe.cjs');
  const i = PRE.indexOf('core.longpaths=true');
  assert.ok(i > 0 && PRE[i - 1] === '-c');
  assert.match(require('node:fs').readFileSync(require.resolve('../../src/core/memory-citations.cjs'), 'utf8'), /\[\.\.\.PRE, '--literal-pathspecs', 'ls-files'/);
});
