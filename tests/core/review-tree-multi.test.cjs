'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-tree-multi.test.cjs — a review over several tasks in several trees (ADR 0054 amendment 1, extended): the reviewer is given every task's
// tree (the assign answer's review block and the first-message line), the grant snapshots every tree, and the hand-back compares every tree, so a
// change made in ANY of them while the review lease was held is flagged. Real core, sandbox store, real git repositories.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { treeLine } = require('../../src/run/review-scratch.cjs');

const { openCore } = core('index.cjs');

let dir, orch;
const cores = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function repo(label) {
  const wt = path.join(dir, `repo-${label}`).split('\\').join('/');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'base');
  return wt;
}
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});
after(async () => {
  for (const c of cores.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});
async function worker(id, wt) {
  if (!cores.has(id)) {
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt });
    cores.set(id, await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false }));
  }
  return cores.get(id);
}
async function doneWork(label, wt) {
  const t = await orch.task.create({ spec: `${label} work`, acceptance: PASS });
  const c = await worker(`coder-${label}`, wt);
  const a = await orch.task.assign({ task_id: t.id, worker_id: `coder-${label}` });
  await c.lease.release({ lease_id: a.new_lease.id, reason: 'done' });
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id, worktree: wt })).state, 'done');
  return t;
}
// One review over `works` (each in its own tree), the reviewer starting in `cwd`; `during()` runs while the lease is held.
async function multiReview(works, reviewer, cwd, during = () => {}) {
  const r = await orch.task.create({ spec: 'review both', depends_on: works.map((w) => w.id), acceptance: { verdict: true } });
  const rc = await worker(reviewer, cwd);
  const a = await orch.task.assign({ task_id: r.id, worker_id: reviewer });
  during();
  await rc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'judged' } });
  const row = await orch.task.evaluate({ task_id: r.id, worktree: cwd });
  return { a, row, check: row.results.checks.find((c) => c.kind === 'verdict') };
}

// The wording both tree lines share (review-scratch.cjs), with the placeholder the several-trees line uses.
const MULTI_HOW = 'read files by absolute path, run git as `git -C <tree> ...`, and run a test or any other command with the tree as its working directory inside the same call (`cd <tree> && <command>`). Judge each task in its own tree.';

test('a review over two tasks in two trees names both trees to the reviewer and snapshots both at the grant', async () => {
  const X = repo('x1'), Y = repo('y1');
  const wx = await doneWork('x1', X), wy = await doneWork('y1', Y);
  const { a } = await multiReview([wx, wy], 'rev-names', X);
  assert.ok(a.new_lease && !a.new_lease.tree.error, `the grant is not an error: ${JSON.stringify(a.new_lease.tree)}`);
  assert.deepStrictEqual(a.review.trees.map((t) => [t.task_id, t.tree]), [[wx.id, X], [wy.id, Y]], 'every covered task\'s tree, in depends_on order');
  assert.strictEqual(a.review.tree, X, 'the first is the primary');
  assert.strictEqual(a.new_lease.tree.others.length, 1, 'the other tree has a grant snapshot of its own');
  assert.strictEqual(a.new_lease.tree.others[0].task_id, wy.id);
  const line = treeLine(a.review);
  assert.ok(line.includes(`task ${wx.id} at ${X}`) && line.includes(`task ${wy.id} at ${Y}`), line);
  assert.match(line, /2 tasks in 2 trees/);
  assert.ok(line.includes(MULTI_HOW), 'the several-trees line says how to work from where the reviewer is');
  assert.ok(!line.includes('cd to a task'), line);
});

test('untouched: neither tree changed; a write in the SECOND tree during the lease is flagged by tree, and the verdict still passes', async () => {
  const X = repo('x2'), Y = repo('y2');
  const wx = await doneWork('x2', X), wy = await doneWork('y2', Y);
  const clean = await multiReview([wx, wy], 'rev-clean', X);
  assert.strictEqual(clean.check.detail.tree_changed, false);
  assert.deepStrictEqual(clean.check.detail.tree.trees.map((t) => t.changed), [false, false]);
  const wx2 = await doneWork('x2b', X), wy2 = await doneWork('y2b', Y);
  const dirty = await multiReview([wx2, wy2], 'rev-dirty', X, () => fs.writeFileSync(path.join(Y, 'b.txt'), 'the reviewer wrote this\n'));
  assert.strictEqual(dirty.check.passed, true, 'a flag, not a refusal');
  assert.strictEqual(dirty.check.detail.tree_changed, true, 'a change in any tree flags the verdict');
  assert.deepStrictEqual(dirty.check.detail.tree.trees.map((t) => [t.task_id, t.changed, t.changed_paths]), [[wx2.id, false, []], [wy2.id, true, ['b.txt']]]);
  assert.match(dirty.check.detail.tree.note, new RegExp(`changed in task ${wy2.id}`));
});

test('two tasks in one tree is still one tree: no others, the single-tree answer', async () => {
  const X = repo('x3');
  const w1 = await doneWork('x3a', X), w2 = await doneWork('x3b', X);
  const { a, check } = await multiReview([w1, w2], 'rev-one', X);
  assert.strictEqual(a.review.trees, undefined);
  assert.strictEqual(a.new_lease.tree.others, undefined);
  assert.strictEqual(check.detail.tree.trees, undefined);
  assert.strictEqual(check.detail.tree_changed, false);
});

test('three tasks in two trees: the reviewer is told all three tasks and which tree each is in', async () => {
  const X = repo('x4'), Y = repo('y4');
  const w1 = await doneWork('x4a', X), w2 = await doneWork('x4b', X), w3 = await doneWork('y4', Y);
  const { a } = await multiReview([w1, w2, w3], 'rev-three', X);
  assert.deepStrictEqual(a.review.trees.map((t) => [t.tree, t.task_ids]), [[X, [w1.id, w2.id]], [Y, [w3.id]]]);
  const line = treeLine(a.review);
  assert.match(line, /3 tasks in 2 trees/);
  assert.ok(line.includes(MULTI_HOW), line);
  assert.ok(line.includes(`tasks ${w1.id}, ${w2.id} at ${X}`) && line.includes(`task ${w3.id} at ${Y}`), line);
});
