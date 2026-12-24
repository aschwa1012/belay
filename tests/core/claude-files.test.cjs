'use strict';
// claude-files.test.cjs — a new task tree gets the main checkout's git-ignored Claude Code files, and nothing else; run start names
// the ones that are neither committed nor ignored. Real git in throwaway repositories under the OS temp dir.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit, guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest);

const { openCore } = core('index.cjs');
const { copyInto, uncommittedLine } = core('claude-files.cjs');
const IGNORE = 'node_modules/\nCLAUDE.md\n.mcp.json\n.claude/*\n!.claude/shared.md\n';

let dir, orch, repo, n = 0;
before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
});
after(async () => { await orch.shutdownOwner(); await orch.close(); cleanup(dir); });

// A repository with its own ignore rules, and a second tree of it at HEAD.
function pair() {
  const top = makeRepo(dir);
  write(top, '.gitignore', IGNORE);
  commit(top, 'rules');
  return { top, tree: () => { const t = `${top}.tree${++n}`; git(top, 'worktree', 'add', '-q', '--detach', t); return t; } };
}
const has = (root, rel) => fs.existsSync(path.join(root, rel));
const reasons = (out) => Object.fromEntries(out.skipped.map((s) => [s.path, s.reason]));

test('both ways to make a task tree copy the ignored files, and the tree stays clean', async () => {
  write(repo, '.gitignore', IGNORE);
  write(repo, '.claude/shared.md', 'committed\n');
  commit(repo, 'rules');
  write(repo, '.claude/shared.md', 'edited, not committed\n');
  write(repo, 'CLAUDE.md', 'rules\n');
  write(repo, '.claude/settings.json', '{}\n');
  write(repo, '.claude/helpers/a.cjs', '1\n');
  git(repo, 'worktree', 'add', '-q', '--detach', '.claude/worktrees/x');
  const a = await orch.task.create({ spec: 'one', files_owned: ['a'], acceptance: { files_within_owned: true }, worktree: true });
  const b = await orch.task.create({ spec: 'two', files_owned: ['b'], acceptance: { files_within_owned: true } });
  const made = (await orch.task.worktreeCreate({ task_id: b.id })).worktree;
  for (const w of [a.worktree, made]) {
    assert.deepStrictEqual([w.claude_files.copied, w.claude_files.skipped], [3, []]);
    assert.ok(has(w.path, '.claude/helpers/a.cjs') && !has(w.path, '.claude/worktrees'));
    assert.strictEqual(fs.readFileSync(path.join(w.path, '.claude/shared.md'), 'utf8'), 'committed\n', 'a tracked file is the committed one');
    assert.strictEqual(git(w.path, 'status', '--porcelain'), '');
  }
});

test('links, secrets, nested repositories, files the tree has and files over the limit are left out and named', async () => {
  const { top, tree } = pair();
  const outside = path.join(dir, 'outside');
  write(outside, 'private.txt', 'x');
  write(top, 'CLAUDE.md', 'mine\n');
  write(top, '.claude/.env', 'KEY=1\n');
  write(top, '.claude/big.bin', 'x'.repeat(5000));
  write(top, '.claude/small.md', 'ok\n');
  fs.symlinkSync(outside, path.join(top, '.claude', 'linked'), 'junction');
  write(top, '.claude/nested/f.txt', 'x');
  git(path.join(top, '.claude/nested'), 'init', '-q');
  const t = tree();
  write(t, 'CLAUDE.md', 'already here\n');
  const out = await copyInto(top, t, { bytes: 1000 });
  assert.strictEqual(out.copied, 1, JSON.stringify(out));
  assert.ok(has(t, '.claude/small.md'));
  assert.strictEqual(fs.readFileSync(path.join(t, 'CLAUDE.md'), 'utf8'), 'already here\n');
  for (const p of ['.claude/.env', '.claude/big.bin', '.claude/linked', '.claude/nested']) assert.ok(!has(t, p), p);
  const why = reasons(out);
  assert.match(why['.claude/.env'], /secret/);
  assert.match(why['.claude/big.bin'], /size limit/);
});

test('a limit keeps the settings and the hooks they call, and cuts the rest', async () => {
  const { top, tree } = pair();
  for (const p of ['agents/a.md', 'agents/b.md', 'hooks/node_modules/m.js', 'hooks/guard.py', 'settings.json']) write(top, `.claude/${p}`, 'x\n');
  const t = tree();
  assert.strictEqual((await copyInto(top, t, { files: 2 })).skipped.length, 3);
  assert.ok(has(t, '.claude/settings.json') && has(t, '.claude/hooks/guard.py'));
});

test('a .claude that is a link is not followed, on either side', async () => {
  const { top, tree } = pair();
  const outside = path.join(dir, 'outside-claude');
  write(outside, 'settings.json', '{}\n');
  write(top, '.gitignore', 'node_modules/\n.claude\n');
  commit(top, 'ignore a link too');
  const t = tree(), u = tree();
  fs.symlinkSync(outside, path.join(top, '.claude'), 'junction');
  await copyInto(top, t);
  assert.ok(!has(t, '.claude'));
  fs.unlinkSync(path.join(top, '.claude'));
  write(top, '.claude/new.md', 'x\n');
  fs.symlinkSync(outside, path.join(u, '.claude'), 'junction');
  const out = await copyInto(top, u);
  assert.match(reasons(out)['.claude'], /link/);
  assert.deepStrictEqual(fs.readdirSync(outside), ['settings.json']);
});

test('a file the tree does not ignore is taken out again', async () => {
  const { top } = pair();
  const old = `${top}.old`;
  git(top, 'worktree', 'add', '-q', '--detach', old, 'HEAD~1'); // cut before the ignore rules
  write(top, 'CLAUDE.md', 'x\n');
  const out = await copyInto(top, old);
  assert.deepStrictEqual([out.copied, out.bytes], [0, 0]);
  assert.strictEqual(git(old, 'status', '--porcelain'), '');
});

test('the run-start line names uncommitted and untracked Claude files, not ignored ones', async () => {
  const { top } = pair();
  write(top, 'CLAUDE.md', 'ignored\n');
  assert.strictEqual(await uncommittedLine(top), null);
  write(top, '.claude/shared.md', 'x\n');
  write(top, 'CLAUDE.local.md', 'x\n');
  git(top, 'add', 'CLAUDE.local.md');
  const line = await uncommittedLine(path.join(top, 'base'));
  assert.ok(line.includes('.claude/shared.md (untracked)') && line.includes('CLAUDE.local.md (uncommitted edits)'), line);
  assert.ok(!line.includes(' CLAUDE.md') && line.includes('git-ignore a private file'), line);
  fs.rmSync(path.join(top, '.claude/shared.md'));
  assert.ok(!(await uncommittedLine(top)).includes('git-ignore'), 'ignoring does nothing for a file git already tracks');
});
