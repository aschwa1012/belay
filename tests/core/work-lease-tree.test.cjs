'use strict';
require('../helpers/git-env.cjs');
// work-lease-tree.test.cjs — a work lease notices a write outside its task's tree (proposed ADR 0092). Real core, sandbox
// store, real git repositories. A write in another live task's tree between the grant and the hand-back is recorded in the
// hand-back (`handoff.foreign_writes`) with the tree, its task and the paths; the task's own tree, a change before the grant
// or after the hand-back, and a missing tree are not flagged and never throw. Detection only: the hand-back is accepted.

const { test: nodeTest, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded

const { openCore } = core('index.cjs');
let dir, orch;
const live = []; // the other tasks of the running test: finished after it, so the next test sees only its own
const cores = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};
function repo(label) {
  const wt = path.join(dir, `repo-${label}`).replace(/[\\]/g, '/');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'base');
  return wt;
}
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});
after(async () => {
  for (const c of cores.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});
async function worker(id, wt) {
  if (!cores.has(id)) {
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt });
    cores.set(id, await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false }));
  }
  return cores.get(id);
}
// A task another worker works in `wt`: assigned, and handed back unless `hold` (then its lease stays open).
async function otherTask(label, wt, hold = false) {
  const t = await orch.task.create({ spec: `other ${label}`, acceptance: PASS });
  const c = await worker(`other-${label}`, wt);
  const a = await orch.task.assign({ task_id: t.id, worker_id: `other-${label}` });
  live.push([t.id, wt]);
  if (!hold) await c.lease.release({ lease_id: a.new_lease.id, reason: 'paused', result: { branch: 'x' } });
  return t;
}
// The task under test: grant, `during()`, hand-back. Returns the task's handoff.
async function mine(label, wt, during = () => {}) {
  const t = await orch.task.create({ spec: `mine ${label}`, acceptance: PASS });
  const c = await worker(`mine-${label}`, wt);
  live.push([t.id, wt]);
  const a = await orch.task.assign({ task_id: t.id, worker_id: `mine-${label}` });
  await during();
  await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b' } });
  return (await orch.task.get({ task_id: t.id })).handoff;
}

afterEach(async () => { for (const [id, wt] of live.splice(0)) await orch.task.evaluate({ task_id: id, worktree: wt }).catch(() => {}); });

test('a write in another live task\'s tree is flagged with its task, tree and paths; the hand-back is still taken', async () => {
  const mineWt = repo('m1'), otherWt = repo('o1');
  const o = await otherTask('o1', otherWt);
  const h = await mine('m1', mineWt, () => fs.writeFileSync(path.join(otherWt, 'stray.txt'), 'x\n'));
  assert.deepStrictEqual(h.result, { branch: 'b' });
  const f = h.foreign_writes;
  assert.strictEqual(f.checked, 1);
  assert.strictEqual(f.changed.length, 1);
  assert.deepStrictEqual([f.changed[0].task_id, f.changed[0].worktree, f.changed[0].changed_paths], [o.id, otherWt, ['stray.txt']]);
  assert.strictEqual(f.changed[0].own_holder, false);
  assert.match(f.changed[0].note, /no work lease on this tree's task was held by another worker/);
});

test('the tree\'s own work-lease holder is named, not blamed', async () => {
  const mineWt = repo('m2'), otherWt = repo('o2');
  await otherTask('o2', otherWt, true);
  const h = await mine('m2', mineWt, () => fs.writeFileSync(path.join(otherWt, 'theirs.txt'), 'x\n'));
  const c = h.foreign_writes.changed[0];
  assert.deepStrictEqual([c.own_holder, c.holders], [true, ['other-o2']]);
  assert.match(c.note, /may be theirs/);
});

test('a write in the task\'s own tree, and none at all, are not flagged', async () => {
  const mineWt = repo('m3'), otherWt = repo('o3');
  await otherTask('o3', otherWt);
  const h = await mine('m3', mineWt, () => fs.writeFileSync(path.join(mineWt, 'mine.txt'), 'x\n'));
  assert.deepStrictEqual(h.foreign_writes.changed, []);
  assert.strictEqual(h.foreign_writes.checked, 1);
});

test('a change before the grant or after the hand-back is not flagged', async () => {
  const mineWt = repo('m4'), otherWt = repo('o4');
  await otherTask('o4', otherWt);
  fs.writeFileSync(path.join(otherWt, 'before.txt'), 'x\n');
  const h = await mine('m4', mineWt);
  fs.writeFileSync(path.join(otherWt, 'after.txt'), 'x\n');
  assert.deepStrictEqual(h.foreign_writes.changed, []);
  assert.deepStrictEqual((await orch.task.get({ task_id: (await orch.task.list({})).tasks.find((x) => x.spec === 'mine m4').id })).handoff.foreign_writes.changed, [], 'the hand-back is not rewritten later');
});

test('a tree that is missing at the hand-back does not throw and is not flagged', async () => {
  const mineWt = repo('m5'), otherWt = repo('o5');
  await otherTask('o5', otherWt);
  const h = await mine('m5', mineWt, () => fs.rmSync(otherWt, { recursive: true, force: true }));
  assert.deepStrictEqual(h.foreign_writes.changed, []);
  assert.strictEqual(h.foreign_writes.unreadable.length, 1);
});

test('past eight other trees only eight are checked, and the fact says so', async () => {
  const mineWt = repo('m6');
  for (let i = 0; i < 9; i++) await otherTask(`cap${i}`, repo(`cap${i}`));
  const f = (await mine('m6', mineWt)).foreign_writes;
  assert.deepStrictEqual([f.checked, f.capped, f.total >= 9], [8, true, true]);
  assert.match(f.note, new RegExp(`only 8 of ${f.total}`));
});
