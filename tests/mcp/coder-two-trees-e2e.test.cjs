'use strict';
require('../helpers/tmp.cjs');
// coder-two-trees-e2e.test.cjs — a pass-mode coder does two tasks in two trees through the real adapter, core, git and run manager, over the fake Claude
// Code executable: it starts in the first tree and works the second from there; the first task is judged; a write into its tree meanwhile is named at the second hand-back; its tree cannot be removed while the coder's
// process runs in it, and can once a restart has put the coder in the second.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { callerFor, sleep } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'live-1';
const fwd = (p) => String(p).split('\\').join('/');
const same = (a, b) => fwd(a).toLowerCase() === fwd(b).toLowerCase();
async function until(fn, what, ms = 60000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(100); }
}

test('one coder, two trees: it stays in the first, which is kept while its process runs there, and a restart puts it in the second', { timeout: 180000 }, async (t) => {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-two-trees-')));
  const repo = makeRepo(dir); const data = `${dir}/data`; const recv = `${dir}/recv.jsonl`;
  const defaults = require('../../src/run/agent-defaults.cjs').writeFile(dir, { types: {}, path: null, surface: 'pass' });
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const a = launch({ run: RUN, data, fake: false, extra: ['--agent-defaults', defaults], env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_RECV_FILE: recv } });
  let wc = null;
  t.after(async () => { if (wc) await wc.close().catch(() => {}); await op.shutdownOwner().catch(() => {}); await op.close().catch(() => {}); await teardown(a, dir); });
  await a.initialize();
  const call = async (name, args) => { const r = await a.call(name, args, 60000); assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent)); return r.structuredContent; };
  const row = async (id) => (await op.task.list({})).tasks.find((x) => x.id === id);
  const cwd = () => JSON.parse(fs.readFileSync(`${data}/workers/w1/argv.json`, 'utf8')).spec.cwd;
  const own = (f) => ({ spec: `write ${f}`, acceptance: { files_within_owned: true }, files_owned: [f], worktree: true });
  await call('task_create', { tasks: [{ id: 'm-1', ...own('a.txt') }, { id: 'm-2', ...own('b.txt') }] });
  const tree1 = (await row('m-1')).worktree.path; const tree2 = (await row('m-2')).worktree.path;
  await call('worker_spawn', { substrate: 'claude-code', worktree: tree1, task_id: 'm-1', prompt: 'go', worker_id: 'w1', agent_type: 'coder' });
  assert.ok(same(cwd(), tree1), cwd());

  write(tree1, 'a.txt', 'a\n'); commit(tree1, 'task m-1');
  wc = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
  await wc.lease.release({ lease_id: (await row('m-1')).lease.id, reason: 'done', result: { summary: 'done' } });
  await call('worker_message', { worker_id: 'w1', text: 'handed back' }); // the turn whose end starts the evaluation
  await until(async () => (await row('m-1')).state === 'done', 'm-1 to be judged');

  write(tree2, 'CLAUDE.md', 'rules of the second tree\n');
  const given = await call('task_assign', { task_id: 'm-2', worker_id: 'w1' });
  assert.ok(given.delivered.sent, JSON.stringify(given.delivered));
  const text = await until(() => fs.readFileSync(recv, 'utf8').split('\n').filter(Boolean).map((l) => fwd(JSON.parse(l).text)).find((x) => x.includes(tree2)), 'the task text');
  assert.match(text, /instructions differ from the ones you started with.*CLAUDE\.md/s);
  await assert.rejects(op.task.worktreeRemove({ task_id: 'm-1' }), (e) => e.code === 'E_WORKER_LIVE');
  write(tree1, 'stray.txt', 'x\n'); // what a project hook told the first tree may do while the second task is worked
  await wc.lease.release({ lease_id: (await row('m-2')).lease.id, reason: 'done', result: { summary: 'done' } });
  const seen = (await row('m-2')).handoff.foreign_writes;
  assert.deepStrictEqual(seen.changed.map((c) => [c.task_id, c.changed_paths]), [['m-1', ['stray.txt']]], 'the hand-back names it, although the task of that tree is done');
  fs.rmSync(path.join(tree1, 'stray.txt'));
  await call('worker_restart', { worker_id: 'w1' });
  assert.ok(same(cwd(), tree2), cwd());
  await op.task.worktreeRemove({ task_id: 'm-1' });
  assert.ok(!fs.existsSync(tree1), 'the folder is gone: no process runs in it');
});
