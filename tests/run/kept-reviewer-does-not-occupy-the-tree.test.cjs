'use strict';
require('../helpers/tmp.cjs');
// A reviewer the plan keeps for the re-review is in the tree by folder but occupies nothing: the home builder's fix and follow-up are leased.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const HOME = require('../../src/run/home.cjs');
const SHIPPED = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold', follow_up: 'plan' };
const gtest = guarded(nodeTest);

// The run manager's spawn as it decides the folder: home.plan (the real code) says home for a builder of a tree task, the tree for a review.
const spawner = (e, spawned, { plantBuilderInTree = false } = {}) => (stepCore) => async (a) => {
  const id = a.worker_id || `${a.agent_type === 'reviewer' ? 'rev' : 'bld'}-${spawned.length + 1}`;
  const pl = (await HOME.plan({ core: e.orch, dataDir: `${e.dir}/data`, workerId: id, substrate: 'claude-code', taskId: a.task_id, worktree: a.worktree })).plan;
  const folder = pl && !plantBuilderInTree ? pl.home : a.worktree;
  spawned.push({ id, task: a.task_id, folder });
  await e.worker(id, folder);
  await stepCore.task.assign({ task_id: a.task_id, worker_id: id });
  return { id };
};
const leaseOf = (e, t) => M.leaseOf(e, t);
const steps = (e) => M.stepsOf(e).map((s) => [s.step, s.task_id, s.outcome, s.error ? String(s.error).slice(0, 400) : null]);

async function setup(label, opts) {
  const e = await M.env({ label });
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const spawned = [];
  e.x = e.exec({ dataDir: `${e.dir}/data`, spawnFor: spawner(e, spawned, opts) });
  const W = await e.orch.task.create({ spec: 'work', acceptance: M.PASS, policy: SHIPPED, files_owned: ['a.txt'] });
  const tree = (await e.op.task.worktreeCreate({ task_id: W.id, repo })).worktree.path;
  await e.tick(); // build: spawns the builder
  const bl = leaseOf(e, W.id); const B = bl.holder;
  write(tree, 'a.txt', 'a\n'); commit(tree, 'work');
  await e.workers.get(B).lease.release({ lease_id: bl.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  await M.evaluate(e, W.id, tree);
  await e.tick(); // review: spawns the reviewer in the tree
  const rvTask = (await M.rowsOf(e)).find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(W.id));
  const rl = leaseOf(e, rvTask.id); const R = rl.holder;
  return { e, W, tree, B, R, rvTask, rl, spawned };
}

const refute = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a is wrong' }] };
const held = { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', clause: 'a', note: 'a could be faster' }] };
const stepOutcome = (e, name) => M.stepsOf(e).filter((x) => x.step === name).map((x) => x.outcome);

gtest('refuted review: the fix is leased to the home builder while the reviewer is kept in the tree', async () => {
  const s = await setup('occ-fix');
  const { e } = s;
  try {
    await e.workers.get(s.R).lease.release({ lease_id: s.rl.id, reason: 'done', result: refute });
    await M.evaluate(e, s.rvTask.id);
    await e.tick();
    const fix = M.fixesOf(e, s.W.id)[0];
    assert.ok(fix, 'a fix task exists');
    assert.deepStrictEqual(stepOutcome(e, 'fix'), ['done']);
    assert.strictEqual(leaseOf(e, fix.id).holder, s.B);
    assert.notStrictEqual(s.spawned.find((x) => x.id === s.B).folder, s.tree, 'the builder was launched from a home folder');
  } finally { await e.close(); }
});

gtest('held with a should-fix: the same-tree follow-up is leased to the home builder', async () => {
  const s = await setup('occ-fup');
  const { e } = s;
  try {
    await e.workers.get(s.R).lease.release({ lease_id: s.rl.id, reason: 'done', result: held });
    await M.evaluate(e, s.rvTask.id);
    for (let i = 0; i < 3; i++) await e.tick();
    assert.deepStrictEqual(stepOutcome(e, 'follow_up'), ['done']);
    const fup = (await M.rowsOf(e)).find((t) => /Follow up/.test(t.spec || ''));
    assert.ok(fup, 'a follow-up task exists');
    assert.strictEqual(leaseOf(e, fup.id).holder, s.B);
  } finally { await e.close(); }
});

gtest('control: a builder planted in the tree gets the fix', async () => {
  const s = await setup('occ-ctl', { plantBuilderInTree: true });
  const { e } = s;
  try {
    await e.workers.get(s.R).lease.release({ lease_id: s.rl.id, reason: 'done', result: refute });
    await M.evaluate(e, s.rvTask.id);
    await e.tick();
    assert.strictEqual(leaseOf(e, M.fixesOf(e, s.W.id)[0].id).holder, s.B);
  } finally { await e.close(); }
});

const home = (e, n) => `${e.dir}/data/workers/${n}/home`;
const askFrom = (e, taskId, n) => e.orch.task.assign({ task_id: taskId, check_only: true, worker_id: n, worktree: home(e, n), substrate: 'claude-code' });

gtest('a reviewer with an OPEN review lease in the tree still occupies it', async () => {
  const s = await setup('occ-open');
  const { e } = s;
  try {
    const bw = (await e.orch.worker.list({})).workers.find((w) => w.id === s.B); // retire the builder, so only the reviewer is in the tree
    await e.orch.worker.write({ id: s.B, substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-b', last_event_at: Date.now(), worktree: bw.worktree });
    const x = await e.orch.task.create({ spec: 'more work', tree_of: s.W.id, files_owned: ['b.txt'], acceptance: { files_within_owned: true } });
    await assert.rejects(askFrom(e, x.id, 'taker-1'), (err) => err.code === 'E_PRECONDITION' && err.detail.tree_occupied === true && err.detail.holder === s.R);
  } finally { await e.close(); }
});

gtest('a folder worker in the tree with no lease at all still occupies it', async () => {
  const e = await M.env({ label: 'occ-none' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const W = await e.orch.task.create({ spec: 'work', acceptance: M.PASS, files_owned: ['a.txt'] });
    const tree = (await e.op.task.worktreeCreate({ task_id: W.id, repo })).worktree.path;
    await e.worker('loose', tree);
    const x = await e.orch.task.create({ spec: 'more work', tree_of: W.id, files_owned: ['b.txt'], acceptance: { files_within_owned: true } });
    await assert.rejects(askFrom(e, x.id, 'taker-2'), (err) => err.code === 'E_PRECONDITION' && err.detail.tree_occupied === true && err.detail.holder === 'loose');
  } finally { await e.close(); }
});

