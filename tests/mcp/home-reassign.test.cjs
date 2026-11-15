'use strict';
require('../helpers/tmp.cjs');
// home-reassign.test.cjs — moving a task away from a live home worker that holds it, through the real adapter (tests/mcp/rpc.cjs) over the fake executable:
// the old holder is stood down and told, the new worker gets the lease and is told the tree, and no moment has two work leases on the tree.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'live-1';
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

test('task_assign of a task a live home worker holds moves it: the holder is stood down and told, the new worker is leased and told the tree', { timeout: 240000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-home-reassign-')).split(path.sep).join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const recv = `${dir}/recv.jsonl`;
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const a = launch({ role: 'orchestrator', run: RUN, data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_RECV_FILE: recv } });
  t.after(async () => { try { await op.shutdownOwner(); } catch { /* may be gone */ } await op.close().catch(() => {}); await teardown(a, dir); });
  await a.initialize();
  const made = await a.call('task_create', { tasks: [{ id: 'hr-1', spec: 'write a.txt', acceptance: PASS, files_owned: ['a.txt'], worktree: true }] }, 120000);
  assert.strictEqual(made.isError, false, JSON.stringify(made.structuredContent));
  const tree = (await op.task.list({})).tasks.find((x) => x.id === 'hr-1').worktree.path.split(path.sep).join('/');
  const s1 = await a.call('worker_spawn', { substrate: 'claude-code', task_id: 'hr-1', prompt: 'work', worker_id: 'old-w' }, 120000);
  assert.strictEqual(s1.isError, false, JSON.stringify(s1.structuredContent));
  const neutral = `${dir}/neutral`; fs.mkdirSync(neutral, { recursive: true });
  const s2 = await a.call('worker_spawn', { substrate: 'claude-code', worktree: neutral, prompt: 'wait', worker_id: 'new-w' }, 120000);
  assert.strictEqual(s2.isError, false, JSON.stringify(s2.structuredContent));
  const texts = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text) : []);
  const n0 = texts().length;

  const r = await a.call('task_assign', { task_id: 'hr-1', worker_id: 'new-w' }, 120000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent) + JSON.stringify(r.content));
  const task = (await op.task.list({})).tasks.find((x) => x.id === 'hr-1');
  assert.ok(task.lease && task.lease.holder === 'new-w' && !task.lease.released_at, `new-w holds it: ${JSON.stringify(task.lease)}`);
  // delivered.sent only means the text is on the worker's stdin: wait on the real event (both workers' texts read by the fake), bounded
  const seen = () => { const s = texts().slice(n0); return s.some((x) => x.includes(`${tree} (absolute path)`)) && s.some((x) => x.includes('hr-1') && !x.includes('(absolute path)')); };
  for (let i = 0; i < 300 && !seen(); i++) await new Promise((res) => setTimeout(res, 100));
  const said = texts().slice(n0);
  assert.ok(said.some((x) => x.includes(`${tree} (absolute path)`)), `the new worker is told the tree: ${JSON.stringify(said)}`);
  assert.ok(said.length >= 2, `the old holder was told too: ${JSON.stringify(said)}`);
  assert.match(JSON.stringify(r.structuredContent), /old-w/, 'the answer names the old holder');
  assert.ok(said.some((x) => x.includes('hr-1') && !x.includes('(absolute path)')), `the old holder is told the task moved: ${JSON.stringify(said)}`);
});
