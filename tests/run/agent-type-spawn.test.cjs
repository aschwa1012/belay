'use strict';
// agent-type-spawn.test.cjs — a worker's agent type is written on its row by the harness at spawn (never taken from a request) and kept
// across a relaunch. A real RunManager over tests/run/fakes/fake-claude.cjs and the fake core.

require('../helpers/tmp.cjs'); // this file starts processes: its own spawn register (spawn-register-isolation.test.cjs)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const W = require('../../src/run/worker.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const mk = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-agent-type-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: d.replace(/\\/g, '/'), worktree: path.join(d, 'wt').replace(/\\/g, '/') };
};
const mgr = (sb, core) => createRunManager({ core, dataDir: sb.data, runId: 'run-agent-type', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });

test('a spawn writes its agent type on the worker row, and a spawn without one writes null', async () => {
  const sb = mk();
  const core = createFakeCore();
  const m = mgr(sb, core);
  try {
    const rev = await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'one', worker_id: 'w-rev', agent_type: 'reviewer' });
    assert.strictEqual(rev.agent_type, 'reviewer');
    const none = await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'one', worker_id: 'w-none' });
    assert.strictEqual(none.agent_type, null);
    assert.strictEqual((await core.worker.get({ worker_id: 'w-rev' })).agent_type, 'reviewer', 'the store row says it, not only the answer');
    const adopted = await W.adopt({ core, workerId: 'w-rev', dataDir: sb.data, runId: null });
    assert.strictEqual(adopted.agentType, 'reviewer', 'an adopting adapter keeps the type from the harness row');
    await assert.rejects(m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'one', worker_id: 'w-bad', agent_type: 'orchestrator' }), (e) => e.code === 'E_ARGS', 'a worker cannot be spawned as the orchestrator type');
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.data); }
});

test('every later row of a worker carries its agent type', () => {
  const sb = mk();
  try {
    const w = W.newWorkerRecord({ id: 'w1', substrate: 'claude-code', worktree: sb.worktree, dataDir: sb.data, agentType: 'coder' });
    for (const state of ['starting', 'running', 'stopped']) assert.strictEqual(W.rowOf(w, state, { runId: 'r', adapterPid: process.pid }).agent_type, 'coder', state);
    const none = W.newWorkerRecord({ id: 'w2', substrate: 'claude-code', worktree: sb.worktree, dataDir: sb.data });
    assert.strictEqual(W.rowOf(none, 'running', { runId: 'r', adapterPid: process.pid }).agent_type, null);
  } finally { cleanup(sb.data); }
});
