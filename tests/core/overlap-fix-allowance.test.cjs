'use strict';
require('../helpers/tmp.cjs');
// overlap-fix-allowance.test.cjs — a fix task (repairs A) is let through the file-overlap rule against an idle task that waits on
// A's work, even when the fixing worker is launched in the repository root (judged as writing in the shared tree). Everything
// else about the rule is unchanged. Throwaway repositories only.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, rejectsCode } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
let dir, orch, repo, n = 0;
const ACC = { files_within_owned: true };

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const worker = (id, worktree) => orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, worktree });

// A done with its own tree; A's fix (repairs A, in A's tree); B open and treeless, depending on `bDeps` (default A), owning A's files.
async function scene(bDeps) {
  const k = ++n, FILES = [`lib/s${k}`], a = `a${k}`, f = `f${k}`, b = `b${k}`;
  await orch.task.create({ id: a, worktree: true, spec: 'a', acceptance: ACC, files_owned: FILES });
  const pa = (await orch.task.get({ task_id: a })).worktree.path;
  write(pa, `lib/s${k}/${a}.js`, 'a\n');
  commit(pa, 'a');
  assert.strictEqual((await orch.task.evaluate({ task_id: a })).state, 'done');
  await orch.task.create({ id: b, spec: 'b', acceptance: ACC, depends_on: bDeps ? bDeps(a) : [a], files_owned: FILES });
  await orch.task.create({ id: f, spec: 'fix', acceptance: ACC, repairs: a, depends_on: [a], tree_of: a, files_owned: FILES });
  return { a, b, f, pa };
}

test('a root-launched worker takes a fix past an idle treeless task that depends on the repaired work', async () => {
  const { a, b, f, pa } = await scene();
  await worker(`w-root-${a}`, repo);
  const got = await orch.task.assign({ task_id: f, worker_id: `w-root-${a}` });
  assert.strictEqual(got.task.state, 'assigned');
  assert.ok(!(got.overlaps || []).some((o) => o.task_id === b), 'an idle dependent is no clash at all, so it is not even reported');
});

test('a home-launched worker takes the fix by a real assign too (it never was refused)', async () => {
  const { a, f } = await scene();
  const id = `w-home-${a}`;
  await worker(id, `${dir}/data/workers/${id}/home`);
  assert.strictEqual((await orch.task.assign({ task_id: f, worker_id: id })).task.state, 'assigned');
});

test('a chain of fixes: the fix of a fix (repairs the root work) is let through too', async () => {
  const { a, b, f, pa } = await scene();
  write(pa, `lib/s${n}/fix.js`, 'f\n');
  commit(pa, 'fix');
  assert.strictEqual((await orch.task.evaluate({ task_id: f })).state, 'done');
  const f2 = `g${n}`;
  await orch.task.create({ id: f2, spec: 'fix 2', acceptance: ACC, repairs: a, depends_on: [f], tree_of: a, files_owned: [`lib/s${n}`] });
  await worker(`w-root-${f2}`, repo);
  assert.strictEqual((await orch.task.assign({ task_id: f2, worker_id: `w-root-${f2}` })).task.state, 'assigned');
  write(pa, `lib/s${n}/fix2.js`, 'g\n');
  commit(pa, 'fix 2');
  assert.strictEqual((await orch.task.evaluate({ task_id: f2 })).state, 'done');
  // a fix naming the intermediate fix (not the root) is let through as well
  const g2 = `h${n}`;
  await orch.task.create({ id: g2, spec: 'fix 3', acceptance: ACC, repairs: f, depends_on: [f2], tree_of: a, files_owned: [`lib/s${n}`] });
  await worker(`w-root-${g2}`, repo);
  assert.strictEqual((await orch.task.assign({ task_id: g2, worker_id: `w-root-${g2}` })).task.state, 'assigned');
  assert.ok(b);
});

test('a dependent that is being worked still refuses the fix: leased, and taken over by the operator', async () => {
  const { b, f } = await scene();
  await worker(`w-b-${n}`, repo);
  await orch.task.assign({ task_id: b, worker_id: `w-b-${n}` });
  await worker(`w-fix-${n}`, repo);
  const e = await rejectsCode(orch.task.assign({ task_id: f, worker_id: `w-fix-${n}` }), 'E_FILES_OVERLAP');
  assert.strictEqual(e.detail.other_task_id, b);

  const s2 = await scene();
  const op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  try { await op.lease.takeControl({ task_id: s2.b }); } finally { await op.close(); }
  await worker(`w-fix2-${n}`, repo);
  const e2 = await rejectsCode(orch.task.assign({ task_id: s2.f, worker_id: `w-fix2-${n}` }), 'E_FILES_OVERLAP');
  assert.strictEqual(e2.detail.other_task_id, s2.b);
});

test('a task that does not depend on the repaired work still refuses the fix', async () => {
  const { f, b } = await scene(() => []);
  await worker(`w-root-${n}`, repo);
  const e = await rejectsCode(orch.task.assign({ task_id: f, worker_id: `w-root-${n}` }), 'E_FILES_OVERLAP');
  assert.strictEqual(e.detail.other_task_id, b);
});

test('a real overlap between two startable tasks in one tree is still refused', async () => {
  await orch.task.create({ id: 'u-1', spec: 'one', acceptance: ACC, files_owned: ['un/x'] });
  const e = await rejectsCode(orch.task.create({ id: 'u-2', spec: 'two', acceptance: ACC, files_owned: ['un/x'] }), 'E_FILES_OVERLAP');
  assert.strictEqual(e.detail.other_task_id, 'u-1');
  await worker('w-u', repo);
  const e2 = await rejectsCode(orch.task.assign({ task_id: 'u-1', worker_id: 'w-u' }).then(() => orch.task.create({ id: 'u-3', spec: 'three', acceptance: ACC, files_owned: ['un/x'] })), 'E_FILES_OVERLAP');
  assert.strictEqual(e2.detail.other_task_id, 'u-1');
});
