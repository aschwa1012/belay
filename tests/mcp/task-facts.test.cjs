'use strict';
require('../helpers/tmp.cjs');
// task-facts.test.cjs — the orchestrator's answers: task_list rows carry blocked_by (the plan executor's own gate, in words) and what runs, task_list with
// task_ids collapses passing command checks (view debug keeps every row), worker_last_reply says what the worker is doing, and an E8 wake keeps the END
// of its cause within the wake's byte cap. No store and no process: synthetic rows and a stub core call.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const V = require('../../src/mcp/views.cjs');
const LR = require('../../src/mcp/last-reply.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'run1';
const PLAN = { build: { worker: 'b1' }, integrate: 'on_hold' };
const row = (id, o = {}) => ({ id, run_id: RUN, state: 'open', seq: 1, spec: `spec ${id}`, depends_on: [], lease: null, policy: PLAN, policy_rev: 1, acceptance: null, integration: null, review: null, files_owned: [], ...o });
const stub = (tasks, extra = {}) => async (m, a) => {
  if (m === 'run.get') return { run: { id: RUN, ended_at: null, paused_at: null } };
  if (m === 'task.list') return { tasks };
  if (m === 'integration.list') return { integrations: [] };
  if (m === 'policy.list') return { rows: [] };
  if (m === 'policy.revisions') return { revisions: [] };
  if (extra[m]) return extra[m](a);
  throw new Error(`unexpected ${m}`);
};

test('task_list carries blocked_by for a task the plan has not started, and nothing for a debug view', async () => {
  const tasks = [row('a'), row('b', { depends_on: ['a'] })];
  const facts = { call: stub(tasks), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'belay-tf-')), runId: RUN };
  try {
    const out = await V.viewed('task_list', {}, async () => ({ tasks }), facts);
    const b = out.tasks.find((t) => t.id === 'b');
    assert.deepStrictEqual([b.blocked_by.for, b.blocked_by.code], ['build', 'dep_not_done']);
    assert.deepStrictEqual(b.depends_on, ['a'], 'a dependency is named by depends_on; its blocked_by does not repeat it in words');
    assert.strictEqual(out.tasks.find((t) => t.id === 'a').ready, true);
    const dbg = await V.viewed('task_list', { view: 'debug' }, async () => ({ tasks }), facts);
    assert.ok(!dbg.tasks.some((t) => t.blocked_by), 'view debug is the core\'s rows unchanged');
    const broken = await V.viewed('task_list', {}, async () => ({ tasks }), { ...facts, call: async () => { throw new Error('store busy'); } });
    assert.match(broken.facts_error, /could not be derived: store busy/, 'a failed read says so; the rows stay');
    assert.strictEqual(broken.tasks.length, 2);
  } finally { fs.rmSync(facts.dataDir, { recursive: true, force: true }); }
});

test('task_list with task_ids names a passing command check in one line and keeps a failing one whole; view debug has every row', async () => {
  const pass = { kind: 'command', argv: ['node', '--test', 'a.test.cjs'], executable: true, exit_code: 0, ms: 900, passed: true, detail: { cwd: 'x', stdout_tail: 'ok', stderr_tail: '', stdout_bytes: 20 } };
  const fail = { kind: 'command', argv: ['node', '--test', 'b.test.cjs'], executable: true, exit_code: 1, ms: 40, passed: false, detail: { stderr_tail: 'not ok 1' } };
  const t = row('a', { state: 'released', results: { passed: false, executable: true, checks: [pass, fail] } });
  const out = await V.viewed('task_list', { task_ids: ['a'] }, async () => ({ tasks: [t] }));
  const checks = out.tasks[0].results.checks;
  assert.deepStrictEqual(checks[0], { kind: 'command', command: 'node --test a.test.cjs', passed: true, ms: 900 });
  assert.strictEqual(checks[1].detail.stderr_tail, 'not ok 1');
  const dbg = await V.viewed('task_list', { task_ids: ['a'], view: 'debug' }, async () => ({ tasks: [t] }));
  assert.deepStrictEqual(dbg.tasks[0].results.checks, [pass, fail]);
});

test('worker_last_reply says what the worker is doing: the open call, how long, and the age of its last event', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-lr-'));
  try {
    fs.mkdirSync(path.join(dir, 'workers', 'w1'), { recursive: true });
    const ts = new Date(Date.now() - 45000).toISOString();
    fs.writeFileSync(path.join(dir, 'workers', 'w1', 'stream.jsonl'), [
      JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: 'm', model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'C:/p/src/a.cjs' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } }),
      JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: 'm2', model: 'm', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }] } }),
    ].join('\n') + '\n');
    const r = LR.read(dir, 'w1');
    assert.strictEqual(r.found, false);
    assert.strictEqual(r.doing.turn, 'in_turn');
    assert.deepStrictEqual([r.doing.open_tool.name, r.doing.open_tool.summary], ['Bash', 'npm test']);
    assert.ok(r.doing.open_tool.open_ms >= 44000 && r.doing.open_tool.open_ms < 120000);
    assert.strictEqual(r.doing.last_tool.name, 'Bash');
    fs.appendFileSync(path.join(dir, 'workers', 'w1', 'stream.jsonl'), `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'y' }] } })}\n${JSON.stringify({ type: 'result', result: 'done', is_error: false })}\n`);
    const after = LR.read(dir, 'w1');
    assert.strictEqual(after.found, true);
    assert.deepStrictEqual([after.doing.turn, after.doing.open_tool], ['between_turns', null], 'a worker that finished its turn has no open call and is between turns');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an E8 wake keeps the end of its cause, inside the wake\'s byte cap', () => {
  const error = 'E_GIT: the integration worktree for belay/integrate/1937f03e could not be added: git worktree add -b belay/integrate/1937f03e -- /work/trees/integrate-1937f03e exited 128: error: unable to create file src/a/very/long/path/x.cjs: Filename too long';
  const t = PW.textOf({ exception: 'E8', task_id: 'abcd1234-aaaa-bbbb-cccc-111122223333', trigger: { table: 'task', id: 't', seq: 3 }, field: 'integrate', detail: { step: 'integrate', error } });
  assert.ok(Buffer.byteLength(t) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(t)} bytes`);
  assert.match(t, /Step integrate failed: E_GIT: .*Filename too long\. Halted\./);
});
