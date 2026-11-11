'use strict';
require('../helpers/tmp.cjs');
// policy-build-fanout.test.cjs — a plan created in one call whose tasks own the same directories: the three-task batch of a real run
// (a first task with a tree, two that follow it) and a fan-out (A, then B and C that both follow A). The core accepts the whole batch,
// and the build step cuts each task its own tree and spawns its builder there: in order for a chain, at the same time for siblings.
// The REAL core over throwaway repositories, the build step run by the plan's own `due` and steps, and a fake spawn that assigns.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit, rejectsCode } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { env, tasksNow, RUN, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const SPAWN = { build: { spawn: { agent_type: 'coder' } } };
const FILES = ['src/mcp', 'src/run', 'tests/mcp', 'tests/run'];
const git = (cwd, ...a) => require('node:child_process').spawnSync('git', a, { cwd, encoding: 'utf8' });

// The step env over the real core: the fake spawn makes a worker in the tree it is given and assigns it the task (as the manager's spawn does).
function stepEnv(e) {
  const calls = { trees: [], spawns: [] };
  return {
    calls,
    env: {
      runId: RUN,
      core: { task: { get: (a) => e.h.task.get(a), worktreeCreate: async (a) => { const r = await e.h.task.worktreeCreate(a); calls.trees.push([a.task_id, r.worktree.path]); return r; } }, run: { get: (a) => e.h.run.get(a) } },
      spawn: async (a) => { const id = `bld-${a.task_id}`; await e.worker(id, a.worktree); await e.orch.task.assign({ task_id: a.task_id, worker_id: id }); calls.spawns.push([a.task_id, a.worktree]); return { id }; },
    },
  };
}
const builds = async (e) => due({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: [] }).filter((c) => c.step === 'build');
async function finish(e, taskId) { // the builder commits in the task's tree, hands back, and the release evaluation judges it done
  const t = await e.h.task.get({ task_id: taskId });
  write(t.worktree.path, `done-${taskId}.txt`, 'x\n'); commit(t.worktree.path, `task ${taskId}`);
  const l = t.lease && t.lease.id ? t.lease : (await e.h.task.get({ task_id: taskId })).lease;
  const w = await e.worker(`bld-${taskId}`);
  await w.lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: taskId, trigger: 'release' })).state, 'done');
}

test('the three-task batch of a real run is accepted whole and built in order, each in its own tree', async () => {
  const e = await env('fanout-chain');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const made = await e.orch.task.create({ tasks: [
      { id: 'pause-tools', worktree: true, spec: 'tools', acceptance: PASS, files_owned: FILES, policy: SPAWN },
      { id: 'message-midturn', spec: 'mid', acceptance: PASS, depends_on: ['pause-tools'], files_owned: FILES, policy: SPAWN },
      { id: 'pause-docs', spec: 'docs', acceptance: PASS, depends_on: ['pause-tools', 'message-midturn'], files_owned: [...FILES, 'src/run/prompts'], policy: SPAWN },
    ] });
    assert.deepStrictEqual((made.tasks || made).map((t) => t.id), ['pause-tools', 'message-midturn', 'pause-docs'], 'all three exist');
    const s = stepEnv(e);
    const order = [];
    for (const id of ['pause-tools', 'message-midturn', 'pause-docs']) {
      const now = await builds(e);
      assert.deepStrictEqual(now.map((c) => c.task_id), [id], `only ${id} is due`);
      assert.strictEqual((await STEPS.run({ ...now[0], worker: `bld-${id}` }, s.env)).outcome, 'done');
      order.push(id);
      await finish(e, id);
    }
    assert.deepStrictEqual(order, ['pause-tools', 'message-midturn', 'pause-docs']);
    const trees = s.calls.spawns.map(([, p]) => p);
    assert.strictEqual(new Set(trees).size, 3, 'three different trees');
    assert.deepStrictEqual(s.calls.trees.map(([id]) => id), ['message-midturn', 'pause-docs'], 'the two dependents were cut their trees when built; the first had one from the batch');
  } finally { await e.close(); }
});

test('siblings that follow one task and own the same directories are accepted, and are built at the same time in their own trees', async () => {
  const e = await env('fanout-siblings');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.task.create({ tasks: [
      { id: 'a', worktree: true, spec: 'a', acceptance: PASS, files_owned: FILES, policy: SPAWN },
      { id: 'b', spec: 'b', acceptance: PASS, depends_on: ['a'], files_owned: FILES, policy: SPAWN },
      { id: 'c', spec: 'c', acceptance: PASS, depends_on: ['a'], files_owned: FILES, policy: SPAWN },
    ] });
    const s = stepEnv(e);
    const first = await builds(e);
    assert.deepStrictEqual(first.map((c) => c.task_id), ['a']);
    await STEPS.run({ ...first[0], worker: 'bld-a' }, s.env);
    await finish(e, 'a');
    const both = await builds(e);
    assert.deepStrictEqual(both.map((c) => c.task_id).sort(), ['b', 'c'], 'both are due together');
    const results = await Promise.all(both.map((c) => STEPS.run({ ...c, worker: `bld-${c.task_id}` }, s.env)));
    assert.deepStrictEqual(results.map((r) => r.outcome + (r.error ? ': ' + r.error : '')), ['done', 'done']);
    const now = await tasksNow(e);
    const bc = now.filter((t) => t.id === 'b' || t.id === 'c');
    assert.ok(bc.every((t) => t.state === 'assigned'), 'both are being worked now');
    assert.notStrictEqual(bc[0].worktree.path, bc[1].worktree.path, 'in trees of their own');
    for (const t of bc) assert.ok(git(t.worktree.path, 'rev-parse', '--git-dir').stdout.includes('worktrees'), 'a linked tree, not the shared checkout');
  } finally { await e.close(); }
});

test('siblings headed for one real tree are still refused: a named worker builds in one directory, and no plan cuts no tree', async () => {
  const e = await env('fanout-refused');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.task.create({ id: 'a', worktree: true, spec: 'a', acceptance: PASS, files_owned: ['d1'], policy: SPAWN });
    await e.orch.task.create({ id: 'n1', spec: 'n1', acceptance: PASS, depends_on: ['a'], files_owned: ['d1'], policy: { build: { worker: 'w1' } } });
    const e1 = await rejectsCode(e.orch.task.create({ id: 'n2', spec: 'n2', acceptance: PASS, depends_on: ['a'], files_owned: ['d1'], policy: { build: { worker: 'w2' } } }), 'E_FILES_OVERLAP');
    assert.strictEqual(e1.detail.other_task_id, 'n1');
    assert.match(e1.message, /task n1 has not started and waits for its dependencies and owns these paths in this tree; give the tasks a plan that spawns their builders/, 'a hint that is true for it');
    await e.orch.task.create({ id: 's1', spec: 's1', acceptance: PASS, depends_on: ['a'], files_owned: ['d2'], policy: SPAWN });
    const e2 = await rejectsCode(e.orch.task.create({ id: 'p1', spec: 'p1', acceptance: PASS, depends_on: ['a'], files_owned: ['d2'], policy: null }), 'E_FILES_OVERLAP');
    assert.strictEqual(e2.detail.other_task_id, 's1');
    await e.orch.task.create({ id: 'p2', spec: 'p2', acceptance: PASS, files_owned: ['d3'], policy: null });
    await rejectsCode(e.orch.task.create({ id: 'p3', spec: 'p3', acceptance: PASS, files_owned: ['d3'], policy: SPAWN }), 'E_FILES_OVERLAP'); // p2 is not built by any plan
    // Activation stays strict: s1 sent by hand into the shared checkout beside a holder there is refused.
    await e.worker('w-main', repo);
    await e.orch.task.assign({ task_id: 'p2', worker_id: 'w-main' });
    await e.orch.task.create({ id: 'x1', spec: 'x1', acceptance: PASS, files_owned: ['d4'], policy: SPAWN });
    const t = await e.orch.task.create({ id: 'x2', spec: 'x2', acceptance: PASS, files_owned: ['d4'], policy: SPAWN });
    assert.strictEqual(t.id, 'x2', 'two spawn plans may share a path');
    await rejectsCode(e.orch.task.assign({ task_id: 'x1', worker_id: 'w-main' }), 'E_FILES_OVERLAP'); // by hand into one real tree, beside x2
  } finally { await e.close(); }
});

test('a dependent built after a real merge is cut from the integration branch, holds its dependency\'s file, and owns the same paths', async () => {
  const fs = require('node:fs');
  const e = await env('fanout-merged');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.task.create({ tasks: [
      { id: 'a', worktree: true, spec: 'a', acceptance: PASS, files_owned: ['lib'], policy: { ...SPAWN, integrate: 'on_hold' } },
      { id: 'b', spec: 'b', acceptance: PASS, depends_on: ['a'], files_owned: ['lib'], policy: SPAWN },
    ] });
    const s = stepEnv(e);
    const first = await builds(e);
    assert.deepStrictEqual(first.map((c) => c.task_id), ['a']);
    await STEPS.run({ ...first[0], worker: 'bld-a' }, s.env);
    const at = await e.h.task.get({ task_id: 'a' });
    write(at.worktree.path, 'lib/from-a.txt', 'a\n'); commit(at.worktree.path, 'task a');
    const w = await e.worker('bld-a');
    await w.lease.release({ lease_id: at.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: 'a', trigger: 'release' })).state, 'done');
    assert.deepStrictEqual(await builds(e), [], 'a is done but not merged: b waits');
    const m = await e.orch.integration.merge({ task_ids: ['a'], into: `belay/integrate/${RUN}`, evaluate: false });
    assert.ok(['merged', 'evaluated'].includes(m.state), m.state);
    const now = await builds(e);
    assert.deepStrictEqual(now.map((c) => [c.task_id, c.from_run]), [['b', true]], 'b is due, cut from the run branch');
    assert.strictEqual((await STEPS.run({ ...now[0], worker: 'bld-b' }, s.env)).outcome, 'done');
    const bt = (await e.h.task.get({ task_id: 'b' })).worktree;
    assert.strictEqual(bt.base_ref, `belay/integrate/${RUN}`);
    assert.ok(fs.existsSync(`${bt.path}/lib/from-a.txt`), 'a\'s file is in b\'s tree');
    assert.notStrictEqual(bt.path, at.worktree.path);
    assert.strictEqual((await e.h.task.get({ task_id: 'b' })).state, 'assigned');
  } finally { await e.close(); }
});
