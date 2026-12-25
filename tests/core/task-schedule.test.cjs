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
    { id: 's-d', spec: 'd', acceptance: ACC, files_owned: ['guide'], depends_on: ['s-a', 's-b'] },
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

test('a dependency that is merged with its checks green is not waited for; one whose checks failed on the merged head is', async () => {
  const rows = core('rows.cjs'), store = orch.owner.engine.store;
  const land = async (id, passed) => { // the rows a finished, merged task leaves
    await orch.task.create({ id, spec: id, acceptance: ACC, files_owned: [id], policy: PLAN });
    const branch = `belay/${id}`, at = Date.now();
    rows.append(store, 'task', { ...rows.current(store, 'task', id), state: 'done', results: { executable: true, passed: true, evaluated_at: at, checks: [] }, worktree: { repo: dir, path: `${dir}/${id}`, branch, base_sha: 'b' } }, 'test', at);
    rows.append(store, 'integration', { id: `int-${id}`, run_id: 'test-run', repo: dir, into_branch: `belay/integrate/${id}`, worktree: `${dir}/int`, created_worktree: false, base_sha: 'b', head_sha: 'h', state: 'evaluated', task_ids: [id], merged: [{ task_id: id, branch, sha: 'h' }], checks: [{ argv: ['x'], task_ids: [id], passed }], passed }, 'test', at);
  };
  await land('m-ok', true);
  await land('m-red', false);
  const out = await orch.task.create({ tasks: [['m-1', ['m-ok']], ['m-2', ['m-ok', 'm-red']]].map(([id, depends_on]) => ({ id, spec: id, acceptance: ACC, depends_on, files_owned: [id], policy: PLAIN })) });
  assert.deepStrictEqual(out.tasks.map((t) => t.start), ['now', 'after m-red (merged, checks green)']);
  for (const t of out.tasks) await orch.task.cancel({ task_id: t.id });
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
  await orch.run.attach({ adapter_pid: process.pid, max_parallel_builds: 4 }); // a declared four still caps at four
  const batch = await orch.task.create({ tasks: ['u1', 'u2', 'u3', 'u4', 'u5'].map((id) => ({ id, spec: id, acceptance: ACC, files_owned: ['cap'], policy: PLAIN })) });
  assert.deepStrictEqual(batch.tasks.map((t) => t.start), ['now', 'now', 'now', 'now', 'after a build slot frees (4 builds at a time; 4 of 4 in use or ahead of it)']);
  await orch.task.create({ id: 'k-a', spec: 'a', acceptance: ACC });
  await orch.task.cancel({ task_id: 'k-a' });
  const k = await orch.task.create({ id: 'k-b', spec: 'b', acceptance: ACC, depends_on: ['k-a'] });
  assert.match(k.start, /^never: k-a is cancelled and a cancelled dependency does not open; cancel this task and create it again without that dependency$/);
});

test('with no cap declared, ten tasks start now and the rest wait for a slot (10 builds at a time)', async () => {
  for (const t of (await orch.task.list({})).tasks) if (t.state === 'open') await orch.task.cancel({ task_id: t.id });
  await orch.run.attach({ adapter_pid: process.pid, max_parallel_builds: null });
  const ids = Array.from({ length: 12 }, (_, i) => `dflt-${i}`);
  const mk = (list) => orch.task.create({ tasks: list.map((id) => ({ id, spec: id, acceptance: ACC, files_owned: ['dflt'], policy: PLAIN })) });
  const batch = { tasks: [...(await mk(ids.slice(0, 10))).tasks, ...(await mk(ids.slice(10))).tasks] }; // a call takes at most ten tasks
  assert.deepStrictEqual(batch.tasks.map((t) => t.start), [...Array(10).fill('now'), ...Array(2).fill('after a build slot frees (10 builds at a time; 10 of 10 in use or ahead of it)')]);
});

test('a task created while the run is paused does not say now, and a leased task takes a build slot', async () => {
  for (const t of (await orch.task.list({})).tasks) if (t.state === 'open') await orch.task.cancel({ task_id: t.id });
  await orch.run.attach({ adapter_pid: process.pid, max_parallel_builds: 4 });
  await orch.run.setPaused({ paused: true, by: 'test' });
  const p = await orch.task.create({ id: 'pz-a', spec: 'a', acceptance: ACC, files_owned: ['pz'], policy: PLAIN });
  assert.strictEqual(p.start, 'after the run resumes (it is paused)');
  await orch.run.setPaused({ paused: false });
  await orch.task.cancel({ task_id: 'pz-a' });
  // two leased tasks: each takes a slot, so only two more can start at once
  for (const id of ['lz-a', 'lz-b']) {
    await orch.task.create({ id, spec: id, acceptance: ACC });
    await orch.worker.write({ id: `w-${id}`, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    await orch.task.assign({ task_id: id, worker_id: `w-${id}` });
  }
  const batch = await orch.task.create({ tasks: ['lz-1', 'lz-2', 'lz-3'].map((id) => ({ id, spec: id, acceptance: ACC, files_owned: ['lz'], policy: PLAIN })) });
  assert.deepStrictEqual(batch.tasks.map((t) => t.start), ['now', 'now', 'after a build slot frees (4 builds at a time; 4 of 4 in use or ahead of it)']);
});

test('a leased fix task takes a build slot, and a cap of one reads in the singular', async () => {
  for (const t of (await orch.task.list({})).tasks) if (t.state === 'open') await orch.task.cancel({ task_id: t.id });
  await orch.run.attach({ adapter_pid: process.pid, max_parallel_builds: 1 });
  await orch.task.create({ id: 'fx-work', spec: 'w', acceptance: ACC });
  await orch.task.create({ id: 'fx-fix', spec: 'f', acceptance: ACC, repairs: 'fx-work' });
  await orch.worker.write({ id: 'w-fx', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-fx', last_event_at: Date.now(), worktree: dir });
  await orch.task.assign({ task_id: 'fx-fix', worker_id: 'w-fx' });
  const t = await orch.task.create({ id: 'fx-new', spec: 'n', acceptance: ACC, files_owned: ['fx'], policy: PLAIN });
  assert.strictEqual(t.start, 'after a build slot frees (1 build at a time; 1 of 1 in use or ahead of it)');
});

test('the answer says how many builders and reviewers the plans in the call spawn, and the live workers', async () => {
  const REV = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, follow_up: 'plan' };
  const none = await orch.task.create({ id: 'ag-0', spec: 'z', acceptance: ACC, files_owned: ['ag/0'], policy: null });
  assert.deepStrictEqual([none.agents.builders, none.agents.reviewers], [0, 0], 'a task with no plan spawns nothing');
  const one = await orch.task.create({ id: 'ag-1', spec: 'a', acceptance: ACC, files_owned: ['ag/1'], policy: REV });
  const { live_workers: live, pending_spawns: _p, parked_workers: _k, ...counts } = one.agents;
  assert.ok(Number.isInteger(live) && live >= 0);
  assert.deepStrictEqual(counts, { builders: 1, reviewers: 1, per_follow_up: { builders: 0, reviewers: 0 } }, 'the work\'s builder takes the follow-up and the reviewer that raised the findings re-checks it: none is added');
  const named = await orch.task.create({ id: 'ag-n', spec: 'n', acceptance: ACC, files_owned: ['ag/n'], policy: { build: { worker: 'w-x' }, review: { worker: 'r-x' }, follow_up: 'plan' } });
  assert.deepStrictEqual([named.agents.builders, named.agents.reviewers, named.agents.per_follow_up], [0, 0, { builders: 0, reviewers: 0 }], 'named workers spawn nothing, and neither does their follow-up');
  const half = await orch.task.create({ id: 'ag-h', spec: 'h', acceptance: ACC, files_owned: ['ag/h'], policy: { build: { spawn: { agent_type: 'coder' } }, follow_up: 'plan' } });
  assert.deepStrictEqual(half.agents.per_follow_up, { builders: 0, reviewers: 0 });
  const batch = await orch.task.create({ tasks: [
    { id: 'ag-2', spec: 'b', acceptance: ACC, files_owned: ['ag/2'], policy: PLAIN },
    { id: 'ag-3', spec: 'c', acceptance: ACC, files_owned: ['ag/3'], policy: { build: { worker: 'w-named' }, review: { spawn: { agent_type: 'reviewer' } } } },
    { id: 'ag-4', spec: 'd', acceptance: ACC, files_owned: ['ag/4'], policy: null },
  ] });
  assert.deepStrictEqual([batch.agents.builders, batch.agents.reviewers], [1, 1]);
  const amended = await orch.task.create({ id: 'ag-4', amend: true, policy: REV });
  assert.deepStrictEqual([amended.agents.builders, amended.agents.reviewers], [1, 1]);
});

test('an amend counts only what the plan will still do: not a fix, not a leased task, not a reviewed one', async () => {
  const REV = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } } };
  await orch.task.create({ id: 'am-w', spec: 'w', acceptance: ACC, files_owned: ['am/w'], policy: null });
  const fixT = await orch.task.create({ spec: 'fix', acceptance: ACC, repairs: 'am-w', files_owned: ['am/f'] });
  const f = await orch.task.create({ id: fixT.id, amend: true, policy: REV });
  assert.deepStrictEqual([f.agents.builders, f.agents.reviewers], [0, 0], 'the plan never builds or reviews a repair');
  await orch.task.create({ id: 'am-r', spec: 'r', acceptance: ACC, files_owned: ['am/r'], policy: null });
  await orch.task.create({ id: 'am-rv', spec: 'review am-r', acceptance: { verdict: true }, depends_on: ['am-r'], policy: null });
  const r = await orch.task.create({ id: 'am-r', amend: true, policy: REV });
  assert.deepStrictEqual([r.agents.builders, r.agents.reviewers], [1, 0], 'a review stands for it: no reviewer is spawned');
});

test('live and parked workers are told apart, and the spawns earlier plans still owe are shown', async () => {
  const first = (await orch.task.create({ id: 'lw-0', spec: 'z', acceptance: ACC, files_owned: ['lw/0'], policy: PLAIN })).agents;
  await orch.worker.write({ id: 'lw-a', substrate: 'claude-code', pid: process.pid, state: 'running' });
  await orch.worker.write({ id: 'lw-p', substrate: 'claude-code', pid: null, state: 'paused', paused_by: 'test', paused_at: Date.now() });
  await orch.worker.write({ id: 'lw-d', substrate: 'claude-code', pid: process.pid, state: 'dead' });
  const second = (await orch.task.create({ id: 'lw-1', spec: 'z', acceptance: ACC, files_owned: ['lw/1'], policy: PLAIN })).agents;
  assert.strictEqual(second.live_workers - first.live_workers, 1, 'one running worker; a dead one is not live');
  assert.strictEqual((second.parked_workers || 0) - (first.parked_workers || 0), 1, 'one parked worker, told apart');
  assert.strictEqual(second.builders, 1);
  assert.strictEqual(second.pending_spawns.builders - ((first.pending_spawns || {}).builders || 0), 1, 'lw-0 was created earlier and has not been spawned: it is pending, not in this call');
});
