'use strict';
// task-schedule.test.cjs — task.create answers, per task, when it can start (`start`) and which open tasks own overlapping files with
// no dependency between them (`side_by_side`).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
let dir, orch;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});
after(async () => { await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

const PLAN = { build: { spawn: { agent_type: 'coder' } }, fix: 'builder', integrate: 'on_hold' };
const PLAIN = { build: { spawn: { agent_type: 'coder' } } };
const ACC = { files_within_owned: true };

test('a batch says per task what it waits for, and which tasks run side by side', async () => {
  const out = await orch.task.create({ tasks: [
    { id: 's-a', spec: 'a', acceptance: ACC, files_owned: ['src/x'], policy: PLAN },
    { id: 's-b', spec: 'b', acceptance: ACC, files_owned: ['src/x/y'], policy: PLAN },
    { id: 's-c', spec: 'c', acceptance: ACC, files_owned: ['src/x'], depends_on: ['s-a'], policy: PLAIN },
    { id: 's-d', spec: 'd', acceptance: ACC, files_owned: ['docs'], depends_on: ['s-a', 's-b'] },
  ] });
  const by = Object.fromEntries(out.tasks.map((t) => [t.id, t]));
  assert.strictEqual(by['s-a'].start, 'now');
  assert.strictEqual(by['s-b'].start, 'now');
  assert.strictEqual(by['s-c'].start, 'after s-a (merged, checks green)', 'a dependency the plan merges is waited for until its merge is green');
  assert.strictEqual(by['s-d'].start, 'after s-a (merged, checks green), s-b (merged, checks green)');
  assert.match(by['s-a'].side_by_side, /^s-b: owned files overlap, no dependency between them, so none waits for another's work; a merge conflict goes back to the builder of the later one as a fix task$/, 'a is beside b only: c depends on it');
  assert.match(by['s-b'].side_by_side, /^s-a, s-c: /, 'b is beside a, and beside c, which does not depend on it');
  assert.ok(!('side_by_side' in by['s-c']) || !/s-a/.test(by['s-c'].side_by_side), 'c waits for a: they are not side by side');
  assert.ok(!('side_by_side' in by['s-d']), 'no overlap, no line');
});

test('a dependency with no merging plan is waited for until it is done, and a single create answers the same way', async () => {
  const a = await orch.task.create({ id: 't-a', spec: 'a', acceptance: ACC, files_owned: ['lib'], policy: PLAIN });
  assert.strictEqual(a.start, 'now');
  const b = await orch.task.create({ id: 't-b', spec: 'b', acceptance: ACC, depends_on: ['t-a'] });
  assert.strictEqual(b.start, 'after t-a (done)');
  assert.ok(!('side_by_side' in b));
  const c = await orch.task.create({ id: 't-c', spec: 'c', acceptance: ACC, files_owned: ['lib/deep'], policy: PLAIN });
  assert.match(c.side_by_side, /^t-a: owned files overlap, no dependency between them, so none waits for another's work$/, 'no merge or fix in the plan, so no conflict sentence');
});

test('past the build cap a task that could start now waits for a slot, and a cancelled dependency is never', async () => {
  for (const t of (await orch.task.list({})).tasks) if (t.state === 'open') await orch.task.cancel({ task_id: t.id }); // the earlier tests' open tasks would count
  const batch = await orch.task.create({ tasks: ['u1', 'u2', 'u3', 'u4', 'u5'].map((id) => ({ id, spec: id, acceptance: ACC, files_owned: ['cap'], policy: PLAIN })) });
  assert.deepStrictEqual(batch.tasks.map((t) => t.start), ['now', 'now', 'now', 'now', 'after a build slot frees (4 builds at a time; 4 of 4 in use or ahead of it)']);
  await orch.task.create({ id: 'k-a', spec: 'a', acceptance: ACC });
  await orch.task.cancel({ task_id: 'k-a' });
  const k = await orch.task.create({ id: 'k-b', spec: 'b', acceptance: ACC, depends_on: ['k-a'] });
  assert.match(k.start, /^never: k-a is cancelled and a cancelled dependency does not open; cancel this task and create it again without that dependency$/);
});
