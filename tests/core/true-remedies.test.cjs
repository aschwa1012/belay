'use strict';
// true-remedies.test.cjs: refusals and tool texts whose remedy was refused or silently ignored, on the real core. Each test makes the call the new words name, in the
// state the words are about, and shows the old remedy was refused: a done task's second release, a tree the sweep or git left gone, fix_from_review with follow_up and
// a worker_id, and the worker's own task listing.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit, rejectsCode } = require('./worktree-helpers.cjs');
const tools = require('../../src/mcp/tools.cjs');

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const SHOULD = { severity: 'should-fix', title: 'gap', note: 'the retry has no test' };

let dir, repo, orch, n = 0;
const clients = [];
before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, fix_hard_cap: 3, fix_hard_cap_source: 'run spec' });
});
after(async () => {
  for (const c of clients) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function worker(id, worktree) {
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: worktree || dir });
  const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
  clients.push(c);
  return c;
}
// The task handed back by a worker; the worker client and the lease id come back for a second release.
async function handBack(taskId, workerId, result, worktree) {
  const c = await worker(workerId, worktree);
  const a = await orch.task.assign({ task_id: taskId, worker_id: workerId });
  await c.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  return { c, lease: a.new_lease.id };
}
async function refutedWork() {
  const name = `w${++n}`;
  let w = await orch.task.create({ spec: `${name} work`, acceptance: PASS, files_owned: [`src/${name}.cjs`] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  write(w.worktree.path, `src/${name}.cjs`, 'work\n');
  commit(w.worktree.path, `${name} work`);
  await handBack(w.id, `c-${name}`, { branch: w.worktree.branch }, w.worktree.path);
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id })).state, 'done');
  const r = await orch.task.create({ spec: `review ${name}`, depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, `j-${name}`, { verdict: 'refuted', summary: 's', findings: [] }, dir);
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  return { w, r, builder: `c-${name}` };
}

test('a tree git no longer lists: the words name the removal and then a call that works, and the old remedy (a new tree) is refused', async () => {
  const { w, r, builder } = await refutedWork();
  git(repo, 'worktree', 'remove', '--force', w.worktree.path); // the removal was cut: git no longer lists the tree
  const refused = await rejectsCode(orch.task.fixFromReview({ review_id: r.id }), 'E_PRECONDITION');
  assert.match(refused.message, new RegExp(`belay worktree remove ${w.id} records its removal; then repeat the call: fix_from_review makes the fix with no tree, and tree_of ${w.id} is refused once its tree is removed, so leave tree_of out`));
  assert.doesNotMatch(refused.message, /task_worktree makes a new tree/);
  const viaTreeOf = await rejectsCode(orch.task.create({ spec: 'work in it', tree_of: w.id }), 'E_PRECONDITION');
  assert.strictEqual(viaTreeOf.detail.tree_gone, true, 'task.create tree_of meets the same refusal');
  await assert.rejects(orch.task.worktreeCreate({ task_id: w.id }), (e) => e.code === 'E_TASK_DONE', 'the old remedy: a new tree for a done task is refused');
  await orch.worker.write({ id: builder, substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: `s-${builder}`, last_event_at: Date.now(), worktree: w.worktree.path }); // a removal refuses while the builder still runs in the tree (E_WORKER_LIVE: stop it first)
  const removed = await orch.task.worktreeRemove({ task_id: w.id }); // belay worktree remove <task>
  assert.ok(removed.worktree.removed_at, 'the removal is recorded');
  await rejectsCode(orch.task.create({ spec: 'work in it', tree_of: w.id }), 'E_PRECONDITION'); // tree_of the removed tree stays refused, as the words say
  const fix = await orch.task.fixFromReview({ review_id: r.id });
  assert.strictEqual(fix.repairs, w.id);
  assert.ok(!fix.worktree, 'the fix is made with no tree');
  const plain = await orch.task.create({ spec: 'work with no inherited tree' });
  assert.ok(plain.id, 'task.create without tree_of works');
});

test('a done task\'s second release: the words say the hand-back stands, and neither old remedy works', async () => {
  const t = await orch.task.create({ spec: 'done once', acceptance: PASS });
  const { c, lease } = await handBack(t.id, 'done-w', { branch: 'b' });
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id, worktree: dir })).state, 'done');
  const withResult = await rejectsCode(c.lease.release({ lease_id: lease, result: { again: 1 } }), 'E_ARGS');
  assert.match(withResult.message, /is done and its hand-back stands: it cannot be replaced, and a done task cannot be assigned again$/);
  assert.doesNotMatch(withResult.message, /release without a result/);
  const without = await rejectsCode(c.lease.release({ lease_id: lease }), 'E_ARGS'); // the old remedy: release without a result
  assert.match(without.message, /already released.*Task \S+ is done and its hand-back stands; a done task cannot be assigned again$/);
  assert.doesNotMatch(without.message, /task_assign\)/);
  await rejectsCode(orch.task.assign({ task_id: t.id, worker_id: 'done-w' }), 'E_TASK_DONE'); // the other old remedy: assign again
  assert.deepStrictEqual((await orch.task.get({ task_id: t.id })).handoff.result, { branch: 'b' }, 'the hand-back stands');
});

test('a released task that is not done keeps its remedy, and it works: the orchestrator assigns it again', async () => {
  const t = await orch.task.create({ spec: 'released only', acceptance: PASS });
  const { c, lease } = await handBack(t.id, 'rel-w', { branch: 'b' });
  assert.strictEqual((await orch.task.get({ task_id: t.id })).state, 'released');
  const second = await rejectsCode(c.lease.release({ lease_id: lease }), 'E_ARGS');
  assert.match(second.message, /The orchestrator can take a new hand-back by assigning this task to you again \(task_assign\)$/);
  const again = await orch.task.assign({ task_id: t.id, worker_id: 'rel-w' });
  assert.ok(again.new_lease && again.new_lease.id !== lease, 'the assign is accepted and grants a new lease');
});

test('fix_from_review with follow_up and worker_id: worker_id is ignored, the follow-up stays open and unleased, and task_assign takes it', async () => {
  const name = `f${++n}`;
  let w = await orch.task.create({ spec: `${name} work`, acceptance: { files_within_owned: true }, files_owned: [`src/${name}.cjs`] });
  w = await orch.task.worktreeCreate({ task_id: w.id });
  write(w.worktree.path, `src/${name}.cjs`, 'work\n');
  commit(w.worktree.path, `${name} work`);
  await handBack(w.id, `c-${name}`, { branch: w.worktree.branch }, w.worktree.path);
  assert.strictEqual((await orch.task.evaluate({ task_id: w.id })).state, 'done');
  const r = await orch.task.create({ spec: `review ${name}`, depends_on: [w.id], acceptance: { verdict: true } });
  await handBack(r.id, `j-${name}`, { verdict: 'holds', summary: 's', findings: [SHOULD] }, dir);
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  const f = await orch.task.fixFromReview({ review_id: r.id, follow_up: true, worker_id: 'fu-w' });
  assert.ok(f.follows_up, 'a follow-up was made');
  assert.ok(!f.assigned && !f.lease, 'worker_id assigned nothing');
  assert.strictEqual(((await orch.task.get({ task_id: f.id })).lease || null), null, 'no lease: the follow-up stays open');
  const wc = await worker('fu-w', f.worktree.path);
  assert.ok(wc, 'a worker in the follow-up\'s tree');
  const a = await orch.task.assign({ task_id: f.id, worker_id: 'fu-w' }); // what the words say takes it
  assert.strictEqual(a.new_lease.holder, 'fu-w');
});

test('a worker cannot read the lease history, is told to list with task_list, and has no tool that reads one task', async () => {
  const w = await worker('lister');
  const refused = await rejectsCode(w.task.list({ leased_to: 'lister' }), 'E_ROLE');
  assert.match(refused.message, /a worker lists its tasks with task_list \(no argument\) and reads one with briefing \(task_id\)$/);
  assert.doesNotMatch(refused.message, /task_get/);
  assert.ok(Array.isArray((await w.task.list({})).tasks), 'task_list with no argument works');
  const names = tools.toolsFor('worker').map((x) => x.name);
  assert.ok(names.includes('task_list') && names.includes('briefing') && !names.includes('task_get'), names.join(','));
  assert.ok(tools.toolsFor('worker').find((x) => x.name === 'briefing').inputSchema.properties.task_id, 'briefing takes a task_id (tests/mcp/true-remedies-briefing.test.cjs calls it through the adapter)');
});
