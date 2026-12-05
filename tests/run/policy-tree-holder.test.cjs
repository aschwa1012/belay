'use strict';
require('../helpers/tmp.cjs');
// policy-tree-holder.test.cjs — proposed ADR 0089 piece 4 in the fix rounds: "who is in this tree" is the worker whose folder is the tree OR the
// holder of its unreleased work lease (core/tree-holder.cjs), so a plan step never starts a second writer in a tree whose lease another worker holds,
// whatever folder that worker runs in. (1) Real core and real plan executor: a fix_checks whose builder is gone, and a worker in a neutral home
// holding a work lease in the tree. (2) The round steps' own guard (writersIn through the Codex hand-over) around a stubbed core.

const { test: nodeTest } = require('node:test');
const test = nodeTest;
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { deadPid } = require('../core/helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RR = require('../../src/run/policy-rounds-run.cjs');

const gtest = guarded(nodeTest);
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);
const CHECK = { commands: [{ argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }] };
const BAD_CHECK = "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n";
const PLAN = { ...M.PLAN, build: { spawn: { agent_type: 'coder' } } };

// a adds bad.txt; b's check fails once a is in the tree it is merged into: both held, merged by the plan, the head red, b's builder retired and unrestartable.
async function redHeadWithoutBuilder(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const work = async (label, files, acceptance) => {
    const t = await e.orch.task.create({ spec: label, acceptance, policy: PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    for (const [f, text] of Object.entries(files)) write(wt, f, text);
    commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, label, 'holds');
    return { t, wt };
  };
  await work('a', { 'bad.txt': 'x\n' }, M.PASS);
  const b = await work('b', { 'check.cjs': BAD_CHECK }, CHECK);
  await e.tick(); // the two merges; the head is red
  await e.orch.worker.write({ id: 'build-b', state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'retire' });
  return b;
}

// What the step does with a fresh coder: records the spawn, as policy-repair's own spawn test does.
const spawner = (e, spawned) => (stepCore) => async (a) => { spawned.push(a); await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
const noRestart = async () => { throw Object.assign(new Error('no session'), { code: 'E_NOT_FOUND' }); };

gtest('control: with nobody in the tree, the fix_checks of a gone builder starts a fresh coder there', async () => {
  const e = await M.env({ label: 'th-control' });
  try {
    const b = await redHeadWithoutBuilder(e);
    const spawned = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: noRestart, spawnFor: spawner(e, spawned) }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'done']]);
    assert.strictEqual(spawned.length, 1);
  } finally { await e.close(); }
});

gtest('a worker in a neutral home holding a work lease in the tree keeps the plan from starting a second coder there', async () => {
  const e = await M.env({ label: 'th-lease' });
  try {
    const b = await redHeadWithoutBuilder(e);
    const home = `${e.dir}/home-nz`; fs.mkdirSync(home, { recursive: true });
    await e.worker('nz', home);
    const sibling = await e.orch.task.create({ spec: 'sibling work', files_owned: ['sib/x.js'], acceptance: M.PASS, tree_of: b.t.id });
    const g = await e.orch.task.assign({ task_id: sibling.id, worker_id: 'nz' });
    assert.strictEqual(g.new_lease.holder, 'nz', 'the neutral-home worker took the tree by its lease');
    const spawned = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: noRestart, spawnFor: spawner(e, spawned) }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'exception']]);
    assert.deepStrictEqual(spawned, [], 'no second worker started');
    const err = M.stepsOf(e).find((s) => s.step === 'fix_checks').error;
    assert.match(err, /nz is in .*(so it is not restarted into the same tree|so no second worker is started there)/, err);
    const wt = (await e.orch.task.get({ task_id: b.t.id })).worktree.path;
    assert.ok(err.includes(wt), 'names the tree');
  } finally { await e.close(); }
});

// ---- the guard itself, on a stubbed core ----
const RUN = 'r1';
function mergeEnv(tasks, workers) {
  const calls = [];
  let made = null;
  const work = { id: 'W', state: 'done', acceptance: { commands: [] }, files_owned: [], worktree: { path: 'C:/wt/W' }, lease: null };
  return {
    runId: RUN, calls,
    core: {
      task: { get: async ({ task_id }) => (task_id === 'W' ? work : task_id === 'F1' ? { id: 'F1', lease: made ? { id: 'L9', holder: made } : null } : { id: task_id, lease: null }), list: async () => ({ tasks: [work, ...tasks] }), create: async (a) => { calls.push({ create: a }); return { id: 'F1' }; } },
      worker: { list: async () => ({ workers: [{ id: 'cx1', substrate: 'codex', state: 'idle', pid_alive: false, worktree: 'C:/wt/W' }, ...workers] }) },
      run: { get: async () => ({ run: { paused_at: null } }) },
    },
    assign: async (a) => { calls.push({ assign: a }); return { delivered: { sent: true } }; },
    spawn: async (a) => { calls.push({ spawn: a }); made = a.worker_id; return { id: a.worker_id }; },
  };
}
const SPEC = 'Integrate conflict: task W conflicts with belay/integrate/r1. Merge or rebase it into your branch and resolve.';
const neutral = { id: 'nz', substrate: 'claude-code', state: 'running', pid_alive: true, worktree: 'C:/home/nz' };
const heldIn = (extra = {}) => ({ id: 'S1', state: 'assigned', depends_on: [], worktree: { path: 'C:/wt/W', inherited_from: 'W' }, lease: { id: 'L1', holder: 'nz', holder_role: 'worker' }, ...extra });
const run = async (e) => RR.RUNNERS.fix_conflict({ step: 'fix_conflict', task_id: 'W', conflict_task: 'W', worker: 'cx1', spec: SPEC }, e);

test('fix_conflict for a Codex builder: a work lease on the tree by a worker elsewhere is a worker in the tree, the step ends as an exception', async () => {
  const e = mergeEnv([heldIn()], [neutral]);
  const res = await run(e);
  assert.strictEqual(res.outcome, 'exception', JSON.stringify(res));
  assert.match(res.error, /nz is working in C:\/wt\/W, so no Claude Code coder is started there/);
  assert.ok(!e.calls.length, 'nothing was written, started or sent');
});

for (const [what, extra, workers] of [
  ['a review lease', { acceptance: { verdict: true }, depends_on: ['W'] }, [neutral]],
  ['a released lease', { lease: null }, [neutral]],
  ['a lease on another tree', { worktree: { path: 'C:/wt/Z' } }, [neutral]],
  ['no lease at all', {}, []],
]) {
  test(`fix_conflict for a Codex builder: ${what} does not put a worker in the tree, the fresh coder starts there`, async () => {
    const e = mergeEnv(what === 'no lease at all' ? [] : [heldIn(extra)], workers);
    const res = await run(e);
    assert.strictEqual(res.outcome, 'done', JSON.stringify(res));
    assert.strictEqual(e.calls.find((x) => x.spawn).spawn.worktree, 'C:/wt/W');
  });
}

test('fix_conflict for a Codex builder: a reviewer started in a home folder, with its review lease open on the tree, is a worker in it', async () => {
  const rv = { id: 'rv', substrate: 'claude-code', state: 'running', pid_alive: true, worktree: 'C:/data/workers/rv/home' };
  const e = mergeEnv([heldIn({ acceptance: { verdict: true }, depends_on: ['W'], lease: { id: 'L2', holder: 'rv', holder_role: 'worker' } })], [rv]);
  const res = await run(e);
  assert.strictEqual(res.outcome, 'exception', JSON.stringify(res));
  assert.match(res.error, /rv is working in C:\/wt\/W, so no Claude Code coder is started there/);
  assert.ok(!e.calls.length, 'nothing was written, started or sent');
});

test('fix_conflict: an idle home worker that handed the work back is kin in the tree (as a folder builder is), so the plan must stop it before a fresh coder starts there', async () => {
  const idleHome = { id: 'bh', substrate: 'claude-code', state: 'idle', pid_alive: true, worktree: 'C:/data/workers/bh/home' };
  const e = mergeEnv([], [idleHome]);
  const w = (await e.core.task.get({ task_id: 'W' }));
  w.handoff = { by: 'bh' };
  const res = await run(e);
  assert.strictEqual(res.outcome, 'exception', JSON.stringify(res));
  assert.match(res.error, /bh is idle in C:\/wt\/W and this run has no way to stop it/);
  assert.ok(!e.calls.length, 'nothing was started');
});

// Finding 1 of the launch review, through the real core and the real plan executor: an idle, live worker in a HOME folder that handed work back in the tree holds no lease and its
// folder is no part of the tree, yet a session that can still be messaged into writing there is kin the plan must stop before a fresh coder starts in that tree.
gtest('a released idle home worker of the work is stopped by the plan before a fresh coder starts in its tree', async () => {
  const e = await M.env({ label: 'th-home-kin' });
  try {
    const b = await redHeadWithoutBuilder(e);
    const home = `${e.dir}/data/workers/kinh/home`; fs.mkdirSync(home, { recursive: true });
    const kin = await e.worker('kinh', home);
    const sibling = await e.orch.task.create({ spec: 'more work in the same tree', files_owned: ['sib/y.js'], acceptance: M.PASS, tree_of: b.t.id, depends_on: [b.t.id] });
    const g = await e.orch.task.assign({ task_id: sibling.id, worker_id: 'kinh' });
    await kin.lease.release({ lease_id: g.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    const wt = (await e.orch.task.get({ task_id: b.t.id })).worktree.path;
    assert.ok(!(await e.orch.task.get({ task_id: sibling.id })).lease, 'it holds no lease');
    const spawned = [], stops = [];
    const stopWorker = async (id) => { stops.push([id, spawned.length]); await e.orch.worker.write({ id, state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'retire' }); };
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: noRestart, spawnFor: spawner(e, spawned), stopWorker }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'done']], JSON.stringify(M.stepsOf(e)));
    assert.deepStrictEqual(stops, [['kinh', 0]], 'the home worker was stopped, before any fresh coder started');
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].worktree, wt, 'the fresh coder starts in the tree the home worker had worked');
  } finally { await e.close(); }
});

gtest('control: a live idle home worker that handed back nothing in the tree is not in it, and the plan starts the fresh coder without stopping it', async () => {
  const e = await M.env({ label: 'th-home-ctl' });
  try {
    const b = await redHeadWithoutBuilder(e);
    const home = `${e.dir}/data/workers/otherh/home`; fs.mkdirSync(home, { recursive: true });
    await e.worker('otherh', home);
    const spawned = [], stops = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: noRestart, spawnFor: spawner(e, spawned), stopWorker: async (id) => { stops.push(id); } }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'done']]);
    assert.deepStrictEqual(stops, []);
    assert.strictEqual(spawned.length, 1);
  } finally { await e.close(); }
});
