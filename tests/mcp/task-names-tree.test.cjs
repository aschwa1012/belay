'use strict';
require('../helpers/tmp.cjs');
// task-names-tree.test.cjs — what a worker is handed names the tree its task is worked in. Through the real adapter (tests/mcp/rpc.cjs) with the
// fake executables: the first message at a spawn and the message at task_assign carry the tree's absolute path and say to work there by absolute
// path; a task with no tree reads nothing new, and a Codex worker is not told where to work. Both are told when node_modules is shared.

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
const TL = require('../../src/run/tree-line.cjs');

const FAKES = path.join(__dirname, '..', 'run', 'fakes');
const FAKE_CLAUDE = path.join(FAKES, 'fake-claude.cjs').split(path.sep).join('/');
const FAKE_CODEX = path.join(FAKES, 'fake-codex.cjs').split(path.sep).join('/');
const ACC = { files_within_owned: true };
const MARK = 'This task is worked in its tree at ';
const SHARED = 'never run `npm ci`'; // said only when the tree's node_modules is a link to the repository's
const fwd = (s) => String(s).split('\\').join('/');

async function rig(t) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-names-tree-')));
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await core.shutdownOwner(); await core.close();
  const recv = `${dir}/recv.jsonl`, codexPrompts = `${dir}/codex-prompts.txt`;
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, BELAY_CODEX_EXE: FAKE_CODEX, FAKE_RECV_FILE: recv, FAKE_CODEX_PROMPT_FILE: codexPrompts } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  const texts = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => fwd(JSON.parse(l).text)) : []);
  return { a, texts, codexPrompts };
}
const create = async (a, spec, worktree) => {
  const r = await a.call('task_create', { spec, acceptance: ACC, files_owned: [`${spec.replace(/\W+/g, '-')}.txt`], ...(worktree ? { worktree: true } : {}) }, 120000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  return r.structuredContent;
};
const waitFor = async (fn, what) => { for (let i = 0; i < 400; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`timed out waiting for ${what}`); };
const spawn = async (a, args) => { const r = await a.call('worker_spawn', { substrate: 'claude-code', prompt: 'go', ...args }, 90000); assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent)); return r; };

test('the first message at a spawn names the task\'s tree, gives its absolute path and says to work there by it', async (t) => {
  const { a, texts } = await rig(t);
  const task = await create(a, 'write the alpha file', true);
  const tree = fwd(task.worktree.path);
  await spawn(a, { worktree: tree, task_id: task.id, worker_id: 'w1' });
  const first = await waitFor(() => texts()[0], 'the first message');
  assert.ok(path.isAbsolute(tree));
  assert.ok(first.includes(`${MARK}${tree} (absolute path)`), first);
  assert.ok(first.includes('by absolute path') && first.includes(`git -C ${tree}`) && first.includes('not in your current folder'), first);
  assert.ok(first.includes('commit your work in your worktree, then call lease_release'), 'today\'s hand-back text is still there');
  assert.ok(!first.includes(SHARED), 'and nothing of node_modules, which is the tree\'s own');
});

test('the message at task_assign names the tree; a task with no tree reads nothing new', async (t) => {
  const { a, texts } = await rig(t);
  const withTree = await create(a, 'write the beta file', true);
  const tree = fwd(withTree.worktree.path);
  const bare = await create(a, 'write the gamma file', false);
  assert.ok(!bare.worktree, 'the second task has no tree');
  await spawn(a, { worktree: tree, worker_id: 'w1', prompt: 'wait' });
  await spawn(a, { worktree: tree, worker_id: 'w2', prompt: 'wait' });
  await waitFor(() => texts().length >= 2, 'both first messages');
  const before = texts().length;
  const as = await a.call('task_assign', { task_id: withTree.id, worker_id: 'w1' }, 90000);
  assert.strictEqual(as.isError, false, JSON.stringify(as.structuredContent));
  const msg = await waitFor(() => texts()[before], 'the assign message');
  assert.ok(msg.includes(`${MARK}${tree} (absolute path)`) && msg.includes(`git -C ${tree}`), msg);
  const as2 = await a.call('task_assign', { task_id: bare.id, worker_id: 'w2' }, 90000);
  assert.strictEqual(as2.isError, false, JSON.stringify(as2.structuredContent));
  const all = texts();
  const msg2 = await waitFor(() => texts().find((x, i) => i >= before && x !== msg), 'the second assign message');
  assert.ok(!msg2.includes(MARK) && !msg2.includes('absolute path'), msg2);
  assert.ok(!all[0].includes(MARK) && !all[1].includes(MARK), 'a spawn without a task reads nothing new');
});

test('a Codex worker reads only the shared node_modules line, and a removed tree names nothing', async (t) => {
  const { a, codexPrompts } = await rig(t);
  const task = await create(a, 'write the delta file', true);
  const tree = fwd(task.worktree.path), modules = path.join(tree, 'node_modules');
  fs.rmSync(modules, { recursive: true }); fs.symlinkSync(path.dirname(tree), modules, 'junction'); // a tree that could not be given its own
  await spawn(a, { substrate: 'codex', worktree: tree, task_id: task.id, worker_id: 'cx1' });
  const prompt = await waitFor(() => fs.existsSync(codexPrompts) && fs.readFileSync(codexPrompts, 'utf8'), 'the Codex prompt');
  assert.ok(!prompt.includes(MARK) && !prompt.includes('by absolute path'), prompt);
  assert.ok(prompt.includes('belay commits your changes in your worktree'), 'the Codex hand-back text is as it was');
  const row = (worktree, acceptance = ACC) => ({ id: 'x', acceptance, ...(worktree ? { worktree } : {}) });
  assert.ok(prompt.includes(SHARED), 'a Codex worker is told that node_modules is shared');
  fs.unlinkSync(modules); fs.mkdirSync(modules);
  assert.strictEqual(TL.treeLine(row({ path: tree }), 'codex'), '', 'a tree with its own node_modules shares nothing');
  assert.strictEqual(TL.treeLine(row({ path: tree, removed_at: 1 }), 'claude-code'), '', 'a removed tree is not named');
  assert.strictEqual(TL.treeLine(row(null), 'claude-code'), '', 'no tree, nothing');
  assert.strictEqual(TL.treeLine(row({ path: tree }, { verdict: true }), 'claude-code'), '', 'a verdict task is not worked in a tree');
  assert.ok(TL.treeLine(row({ path: tree }), 'claude-code').includes(MARK), 'a live one is');
});
