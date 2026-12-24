'use strict';
// instruction-changes.test.cjs: a task's work that changes files that steer an agent is a fact on its results (`instruction_files`), never a check; a forced
// merge of work no evaluation read carries it on its merged entry. Real git in throwaway repositories.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, git, guarded } = require('./worktree-helpers.cjs');

const { openCore } = core('index.cjs');
const slow = guarded(test);
const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
let dir, orch, op;

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
});
after(async () => { await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

function repoWithRules() {
  const repo = makeRepo(dir);
  write(repo, 'CLAUDE.md', 'root\n');
  write(repo, 'web/CLAUDE.md', 'web\n');
  commit(repo, 'rules');
  return repo;
}
async function tree(repo) {
  const t = await orch.task.create({ spec: 'work', acceptance: OK });
  return { id: t.id, ...(await op.task.worktreeCreate({ task_id: t.id, repo })).worktree };
}

slow('changed, removed, nested and uncommitted instruction files are on the results, a source file is not, and the task is still done', async () => {
  const w = await tree(repoWithRules());
  fs.rmSync(path.join(w.path, 'web/CLAUDE.md'));
  write(w.path, 'api/.claude/settings.json', '{}\n');
  write(w.path, 'src/CLAUDE.md.txt', 'a name that only looks alike\n');
  write(w.path, 'src/a.js', '1\n');
  commit(w.path, 'work');
  write(w.path, '.mcp.json', '{}\n');
  const e = await orch.task.evaluate({ task_id: w.id });
  assert.strictEqual(e.state, 'done');
  const f = e.results.instruction_files;
  assert.deepStrictEqual([f.paths, f.removed, f.count], [['.mcp.json', 'api/.claude/settings.json', 'web/CLAUDE.md'], ['web/CLAUDE.md'], 3]);
  assert.strictEqual(git(w.path, 'diff', '--name-only', f.base, f.head, '--', '.mcp.json'), '.mcp.json', 'the recorded range shows the uncommitted file too');
});

slow('a change another task made, merged in from the run\'s branch, is not this task\'s; a forced merge of unread work carries its own', async () => {
  const repo = repoWithRules();
  const a = await tree(repo), b = await tree(repo);
  write(a.path, 'CLAUDE.md', 'from a\n');
  commit(a.path, 'a');
  const row = await orch.integration.merge({ task_ids: [a.id], force: true, reason: 'not evaluated' });
  assert.deepStrictEqual(row.merged[0].instruction_files.paths, ['CLAUDE.md']);
  write(b.path, 'src/b.js', '1\n');
  commit(b.path, 'b');
  git(b.path, 'merge', '-q', '--no-edit', row.into_branch);
  const e = await orch.task.evaluate({ task_id: b.id });
  assert.strictEqual(e.state, 'done');
  assert.strictEqual(e.results.instruction_files, undefined);
});
