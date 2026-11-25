'use strict';
require('../helpers/tmp.cjs');
// named-build-pool.test.cjs — through the real adapter: tasks whose plan names one builder are each cut a tree of their own when built, one after another
// behind that builder; task_create and task_list answer for them as for any planned work.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for the event'); await new Promise((r) => setTimeout(r, 100)); } };

test('named builder, two tasks: task_create answers the plan, task_list shows one tree-cut task held and the other waiting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-nbp-')).split(path.sep).join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await orch.worker.write({ id: 'b1', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-b1', last_event_at: Date.now(), worktree: `${data}/workers/b1/home` });
  await orch.worker.write({ id: 'rv', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-rv', last_event_at: Date.now(), worktree: `${data}/workers/rv/home` });
  await orch.shutdownOwner(); await orch.close();
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  const made = await a.call('task_create', { tasks: ['p-a', 'p-b'].map((id) => ({ id, spec: `write ${id}.txt`, acceptance: PASS, policy: PLAN })) }, 60000);
  assert.strictEqual(made.isError, false, JSON.stringify(made.structuredContent));
  assert.deepStrictEqual(made.structuredContent.tasks.map((x) => [x.id, x.state, x.policy.build]), [['p-a', 'open', { worker: 'b1' }], ['p-b', 'open', { worker: 'b1' }]], 'created open, naming the one builder, with no notice about trees');
  const r = await until(async () => { const x = (await a.call('task_list', {})).structuredContent.tasks; return x.find((y) => y.id === 'p-a' && y.lease) ? x : null; });
  const [x, y] = ['p-a', 'p-b'].map((id) => r.find((z) => z.id === id));
  assert.deepStrictEqual([x.state, x.lease.holder, x.branch], ['assigned', 'b1', 'belay/p-a'], 'the first is held by the builder, in a tree of its own');
  assert.deepStrictEqual([y.state, y.lease, y.branch], ['open', undefined, undefined], 'the second has no lease and no tree yet');
  assert.deepStrictEqual([y.blocked_by.for, y.blocked_by.code], ['build', 'waiting_builder'], 'it queues behind the builder');
  assert.match(y.blocked_by.text, /waiting for builder b1, busy with task p-a/);
});
