'use strict';
require('../helpers/tmp.cjs');
// tree-lease-assign.test.cjs — proposed ADR 0089 pieces 2 and 4 through the real adapter (the exact live call): what the orchestrator reads at
// task_assign when a Claude Code worker asks for a tree whose work lease another worker holds, and at integrate when the task's tree has a
// work lease held by a worker whose folder is elsewhere. The answers name the holder, the tree and the remedy; nothing is written by a refusal.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

// A work W with its own tree and a commit; a sibling S in W's tree (tree_of) leased to a Claude Code worker whose folder is a neutral home; a second neutral worker.
async function seed(dir, repo, data) {
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const home = `${dir}/home`; fs.mkdirSync(home, { recursive: true });
  const w = await orch.task.create({ spec: 'write a.txt', acceptance: PASS, files_owned: ['a.txt'] });
  const wt = (await op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  const s = await orch.task.create({ spec: 'write s.txt', acceptance: PASS, files_owned: ['s.txt'], tree_of: w.id });
  for (const id of ['holder', 'asker']) await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: home });
  const lease = (await orch.task.assign({ task_id: s.id, worker_id: 'holder' })).new_lease;
  await op.close(); await orch.shutdownOwner(); await orch.close();
  return { w, s, wt, lease };
}

test('task_assign names the holder, the tree and the remedy; integrate refuses a task still being worked by the lease holder; nothing is written', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-tree-lease-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const x = await seed(dir, repo, data);
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();

  const r = await a.call('task_assign', { task_id: x.w.id, worker_id: 'asker' }, 60000);
  assert.strictEqual(r.isError, true, JSON.stringify(r.structuredContent));
  const text = JSON.stringify(r.structuredContent) + JSON.stringify(r.content);
  for (const need of ['holder', x.wt.split('/').pop(), x.lease.id, x.s.id]) assert.ok(text.includes(need), `${need} is named: ${text}`);
  assert.match(text, /wait until holder releases it/);
  const listed = (await a.call('task_list', {})).structuredContent.tasks;
  const w = listed.find((y) => y.id === x.w.id), sib = listed.find((y) => y.id === x.s.id);
  assert.ok(w && !w.lease, 'the refused task holds no lease');
  assert.ok(sib && sib.lease && sib.lease.holder === 'holder', 'the holder keeps its lease');

  // the merge of the work is refused while the sibling's lease stands, though the holder's folder is a neutral home
  const m = await a.call('integrate', { task_ids: [x.w.id], force: true, reason: 'the refusal under test', evaluate: false }, 60000);
  assert.strictEqual(m.isError, true, JSON.stringify(m.structuredContent));
  const mtext = JSON.stringify(m.structuredContent) + JSON.stringify(m.content);
  assert.match(mtext, /E_WORKER_LIVE/);
  assert.ok(mtext.includes('holder') && mtext.includes(x.lease.id) && mtext.includes(x.s.id), mtext);
});
