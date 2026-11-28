// compose.test.cjs — ADR 0058 decisions 9 and 10 as pure functions: the compact spawn answer, and `seq` named `rev` in answers.
'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`

const test = require('node:test');
const assert = require('node:assert');
const { revOf, compactSpawn } = require('../../src/mcp/compose.cjs');

test('revOf renames seq to rev at every depth, leaves everything else, and never overwrites a rev', () => {
  const row = { seq: 4, id: 't', lease: { seq: 9, id: 'l' }, list: [{ seq: 1 }, 'x', null], text: 'seq stays in text' };
  assert.deepStrictEqual(revOf(row), { rev: 4, id: 't', lease: { rev: 9, id: 'l' }, list: [{ rev: 1 }, 'x', null], text: 'seq stays in text' });
  assert.deepStrictEqual(revOf({ seq: 1, rev: 2 }), { seq: 1, rev: 2 });
  assert.strictEqual(revOf(null), null);
  assert.strictEqual(revOf(3), 3);
});

test('compactSpawn keeps what the orchestrator acts on and leaves the launch receipt out', () => {
  const full = {
    id: 'w', substrate: 'claude-code', pid: 7, state: 'running', session_id: 's', adapter_pid: 1, worktree: '/w', task_id: null, started_at: 5, ready_ms: 9,
    model: 'claude-sonnet-5-5', argv_hash: 'abc', pid_created: 1, surface: { builtins: ['Read'], plugins: [] }, instructions: { sha: 'x' },
    agent: { effort: { value: 'high', source: 'agent_type' } }, input_tokens: 0, permission_mode_effective: 'auto',
  };
  const c = compactSpawn(full);
  assert.deepStrictEqual(c, { id: 'w', substrate: 'claude-code', pid: 7, state: 'running', session_id: 's', adapter_pid: 1, worktree: '/w', task_id: null, started_at: 5, ready_ms: 9, model: 'claude-sonnet-5-5', permission_mode_effective: 'auto', model_source: 'reported', effort: 'high', tools: ['Read'] });
  // Codex reports no model: the requested one is named as requested (B5).
  const codex = compactSpawn({ id: 'c', substrate: 'codex', model: null, agent: { model: { value: 'gpt-6.1-sol', source: 'agent_type' } } });
  assert.deepStrictEqual([codex.model, codex.model_source], ['gpt-6.1-sol', 'requested']);
  assert.deepStrictEqual([compactSpawn({ id: 'c', model: null }, 'm-1').model, compactSpawn({ id: 'c', model: null }).model_source], ['m-1', undefined]);
  assert.deepStrictEqual(compactSpawn({ id: 'w', effort_requested: 'low', tools: ['Bash'], permission_mode_degraded: true }), { id: 'w', effort: 'low', tools: ['Bash'], permission_mode_degraded: true });
});

test('task_assign reports a message held for a compaction as queued, not sent', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const calls = [];
  const callCore = async (m, a) => (m === 'task.assign' ? { task: { id: a.task_id, spec: 'do it', state: 'assigned' }, new_lease: { id: 'L1' } } : m === 'task.get' ? { id: a.task_id, state: 'assigned', lease: { id: 'L1' } } : { text: `task ${a.task_id} state=assigned lease=L1.` });
  const reply = (queued) => ({ _worker: () => ({}), message: async (a) => { calls.push(a); return queued ? { worker_id: a.worker_id, channel: 'queued', queued: true, position: 1, bytes: 9 } : { worker_id: a.worker_id, channel: 'stdin', bytes: 9 }; } });
  const held = await createCompose({ callCore, manager: () => reply(true) }).assign({ task_id: 't1', worker_id: 'w1' });
  assert.deepStrictEqual([held.delivered.sent, held.delivered.queued, held.delivered.channel], [false, true, 'queued']);
  const now = await createCompose({ callCore, manager: () => reply(false) }).assign({ task_id: 't1', worker_id: 'w1' });
  assert.deepStrictEqual([now.delivered.sent, now.delivered.queued, now.delivered.channel], [true, false, 'stdin']);
  assert.match(calls[0].text, /lease_release with lease_id L1/);
});

test('task_cancel tells the worker whose lease it ended, once, naming the task and the lease; a stranger is reported, not messaged', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const calls = [];
  const out = (holder) => ({ task: { id: 't9', state: 'cancelled' }, released_lease: holder ? { id: 'L9', holder, holder_role: 'worker' } : null, files_released: [] });
  const mgr = { _worker: (id) => (id === 'w9' ? { id: 'w9', substrate: 'claude-code', child: {}, settled: false, state: 'running', turnEnded: true, bgTasks: new Map() } : null), message: async (a) => { calls.push(a); return { worker_id: a.worker_id, channel: 'stdin', bytes: 1 }; } };
  mgr.standDown = (a) => require('../../src/run/stand-down.cjs').standDown(mgr, { core: { task: { get: async () => ({ id: 't9', state: 'cancelled' }) } } }, a); // the real stand-down over the stub manager
  const c = (holder) => createCompose({ callCore: async () => out(holder), manager: () => mgr });
  const told = await c('w9').cancel({ task_id: 't9', reason: 'the plan changed' });
  assert.deepStrictEqual([told.task.state, told.notified.sent, calls.length], ['cancelled', true, 1]);
  assert.match(calls[0].text, /task t9 was cancelled \(the plan changed\), and your lease L9 on it has ended/);
  const stranger = await c('w-other').cancel({ task_id: 't9' });
  assert.deepStrictEqual([stranger.notified.sent, calls.length], [false, 1]);
  assert.match(stranger.notified.reason, /not launched by this session/);
  assert.strictEqual((await c(null).cancel({ task_id: 't9' })).notified, null, 'no lease, nobody to tell');
});

test('M24: task_assign to a worker this session did not launch assigns, sends nothing, and says why', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const sent = [];
  const callCore = async (m, a) => (m === 'task.assign' ? { task: { id: a.task_id, spec: 'x', state: 'assigned' }, new_lease: { id: 'L2' } } : m === 'task.get' ? { id: a.task_id, state: 'assigned', lease: { id: 'L2' } } : { text: 'line' });
  const mgr = { _worker: (id) => (id === 'mine' ? {} : null), message: async (a) => { sent.push(a); return { channel: 'stdin', bytes: 1 }; } };
  const out = await createCompose({ callCore, manager: () => mgr }).assign({ task_id: 't2', worker_id: 'adopted' });
  assert.deepStrictEqual([out.task.state, out.delivered.sent, sent.length], ['assigned', false, 0]);
  assert.match(out.delivered.reason, /not launched by this session/);
  const none = await createCompose({ callCore, manager: () => null }).assign({ task_id: 't2', worker_id: 'mine' });
  assert.deepStrictEqual([none.delivered.sent, sent.length], [false, 0], 'no run manager open: no channel either');
});

test('task_assign tells a coder in the task\'s own worktree to commit first, and never a reviewer or a task with no tree', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const said = async (task) => {
    const calls = [];
    const callCore = async (m, a) => (m === 'task.assign' ? { task: { id: a.task_id, spec: 'do it', state: 'assigned', ...task }, new_lease: { id: 'L1' } } : m === 'task.get' ? { id: a.task_id, state: 'assigned', lease: { id: 'L1' } } : { text: `task ${a.task_id} state=assigned lease=L1.` });
    await createCompose({ callCore, manager: () => ({ _worker: () => ({}), message: async (a) => { calls.push(a); return { channel: 'stdin' }; } }) }).assign({ task_id: 't1', worker_id: 'w1' });
    return calls[0].text;
  };
  const tree = { worktree: { path: 'C:/r.worktrees/t1', branch: 'belay/t1', removed_at: null } };
  assert.match(await said(tree), /When you are finished, commit your work in your worktree, then call lease_release/);
  assert.match(await said({ ...tree, acceptance: { verdict: true } }), /When you are finished, call lease_release/);
  assert.match(await said({}), /When you are finished, call lease_release/);
  assert.match(await said({ worktree: { ...tree.worktree, removed_at: 5 } }), /When you are finished, call lease_release/);
});

test('worker_spawn with a task_id answers the lease it holds, its expires_at and how belay keeps it; no task, no lease field', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const row = { id: 'w1', substrate: 'claude-code', task_id: 't1', state: 'running' };
  const lease = { id: 'L1', holder: 'w1', holder_role: 'worker', ttl_ms: 600000, expires_at: 1234 };
  const asked = [];
  const callCore = async (m, a) => { asked.push([m, a]); return { id: a.task_id, lease }; };
  const c = createCompose({ callCore, openManager: async () => ({ spawn: async () => row }), manager: () => null });
  const out = await c.spawn({ substrate: 'claude-code', prompt: 'p', task_id: 't1' });
  assert.deepStrictEqual([out.lease.id, out.lease.expires_at, out.lease.ttl_ms], ['L1', 1234, 600000]);
  assert.match(out.lease.renewal, /renews it while the worker runs/);
  assert.deepStrictEqual(asked, [['task.get', { task_id: 't1' }]]);
  // Another holder, a failed read, or no task: the answer is the compact row alone.
  const other = createCompose({ callCore: async () => ({ lease: { ...lease, holder: 'w2' } }), openManager: async () => ({ spawn: async () => row }), manager: () => null });
  assert.ok(!('lease' in await other.spawn({ substrate: 'claude-code', prompt: 'p', task_id: 't1' })));
  const broken = createCompose({ callCore: async () => { throw new Error('x'); }, openManager: async () => ({ spawn: async () => row }), manager: () => null });
  assert.strictEqual((await broken.spawn({ substrate: 'claude-code', prompt: 'p', task_id: 't1' })).id, 'w1');
  const bare = createCompose({ callCore, openManager: async () => ({ spawn: async () => ({ id: 'w3' }) }), manager: () => null });
  assert.ok(!('lease' in await bare.spawn({ substrate: 'claude-code', prompt: 'p' })));
  assert.strictEqual(asked.length, 1, 'a spawn with no task reads no task');
});

test('task_assign names the reviewed tree when it is not the reviewer\'s working directory, and says nothing when it is', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const sent = [];
  const run = async (review) => {
    const callCore = async (m, a) => (m === 'task.assign' ? { task: { id: a.task_id, spec: 'judge', state: 'assigned' }, new_lease: { id: 'L2' }, review } : m === 'task.get' ? { id: a.task_id, state: 'assigned', lease: { id: 'L2' } } : { text: 'head' });
    const mgr = { _worker: () => ({}), message: async (a) => { sent.push(a.text); return { worker_id: a.worker_id, channel: 'stdin', bytes: 1 }; } };
    await createCompose({ callCore, manager: () => mgr }).assign({ task_id: 't1', worker_id: 'r1' });
    return sent[sent.length - 1];
  };
  const said = await run({ tree: 'C:/p/tree-b', cwd: 'C:/p/tree-a', reviewed_task_id: 't0' });
  assert.ok(said.includes('Review the tree at C:/p/tree-b (your working directory is C:/p/tree-a); read files by absolute path, run git as `git -C C:/p/tree-b ...`, and run a test or any other command with the tree as its working directory inside the same call (`cd C:/p/tree-b && <command>`).'), said);
  assert.doesNotMatch(await run({ tree: 'C:/p/tree-a', cwd: 'C:/P/TREE-A/', reviewed_task_id: 't0' }), /Review the tree at/);
  assert.doesNotMatch(await run(undefined), /Review the tree at/);
});
