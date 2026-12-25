'use strict';
// check-leftovers.test.cjs — what checks leave behind blocks nothing: in the integration tree belay made it is put back, never through a
// link and never in a tree that is not belay's or that a check left mid-way; and in a task's tree it is not taken for the task's change.
// Real git in throwaway repositories.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { git, makeRepo, write, commit, rejectsCode, stageRuns, guarded } = require('./worktree-helpers.cjs');

const slow = guarded(test);
const { openCore } = core('index.cjs');

let dir, orch, op, n = 0;
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  await stageRuns(`${dir}/data`, ['left-1', 'left-2', 'left-3', 'left-4']);
  op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
});
after(async () => {
  await op.close();
  await orch.shutdownOwner();
  await orch.close();
  cleanup(dir);
});

const into = () => `belay/integrate/left-${++n}`;
const node = (code) => ({ argv: [process.execPath, '-e', `const fs = require('fs');${code}`] });
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

async function work(repo, rel, acceptance = { commands: [node('')] }) {
  const t = await orch.task.create({ spec: `write ${rel}`, files_owned: [rel], acceptance });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  write(w.path, rel, 'work\n');
  commit(w.path, `add ${rel}`);
  return orch.task.evaluate({ task_id: t.id });
}

// A repository with two tracked files and a folder, all checked out as written.
function repoOf() {
  const repo = makeRepo(dir);
  write(repo, 'lock.json', 'one\n');
  write(repo, 'gone.txt', 'here\n');
  write(repo, 'deep/x.txt', 'ours\n');
  commit(repo, 'more');
  return repo;
}

slow('what the checks of a merge leave is put back, the next merge goes in, and no check of that merge is reused', async () => {
  const repo = repoOf(), br = into(), outside = path.join(dir, `outside-${n}`), counter = path.join(dir, `count-${n}`);
  write(outside, 'mine.txt', 'mine\n');
  const a = await work(repo, 'a.txt'), b = await work(repo, 'b.txt');
  const messy = node(`fs.appendFileSync(${JSON.stringify(counter)}, 'x');
    fs.mkdirSync('node_modules', { recursive: true }); fs.writeFileSync('node_modules/kept.js', '1'); fs.writeFileSync('node_modules/.gitignore', '');
    fs.writeFileSync('.gitignore', '# nothing\\n');
    fs.mkdirSync('dist/sub', { recursive: true }); fs.writeFileSync('dist/sub/[a].js', '1'); fs.writeFileSync('lock.json', 'two\\n'); fs.unlinkSync('gone.txt');
    fs.writeFileSync('staged.txt', '1'); require('child_process').execFileSync('git', ['add', '-A'], { windowsHide: true });
    fs.symlinkSync(${JSON.stringify(outside)}, 'link', 'junction');`);
  const r1 = await orch.integration.merge({ task_ids: [a.id], into: br, checks: [messy] });
  assert.strictEqual(r1.passed, true, JSON.stringify(r1.checks));
  assert.strictEqual(git(r1.worktree, 'status', '--porcelain'), '');
  assert.deepStrictEqual([read(r1.worktree, 'lock.json'), read(r1.worktree, 'gone.txt'), fs.existsSync(path.join(r1.worktree, 'dist'))], ['one\n', 'here\n', false]);
  assert.deepStrictEqual([read(r1.worktree, 'node_modules/kept.js'), read(r1.worktree, 'node_modules/.gitignore')], ['1', ''], 'what git ignores stays, though the check had rewritten .gitignore');
  assert.ok(!r1.check_leftovers.paths.some((p) => p.startsWith('node_modules')), 'and is not told as left by the checks');
  assert.strictEqual(read(outside, 'mine.txt'), 'mine\n', 'nothing is deleted through a link');
  assert.ok(r1.check_leftovers.paths.includes('dist/sub/[a].js') && !r1.check_leftovers.kept, JSON.stringify(r1.check_leftovers));

  const again = await orch.integration.merge({ task_ids: [a.id], into: br, checks: [messy] });
  assert.deepStrictEqual([again.reused_checks, read(counter)], [undefined, 'xx']);
  const r2 = await orch.integration.merge({ task_ids: [b.id], into: br });
  assert.deepStrictEqual([r2.state, r2.passed, r2.check_leftovers], ['evaluated', true, undefined]);
});

slow('a folder that a check replaced by a link is the repository\'s again, and what the link led to is not written to', async () => {
  const repo = repoOf(), br = into(), outside = path.join(dir, `outside-${n}`);
  write(outside, 'x.txt', 'theirs\n');
  const a = await work(repo, 'a.txt');
  const r = await orch.integration.merge({ task_ids: [a.id], into: br, checks: [node(`fs.rmSync('deep', { recursive: true }); fs.symlinkSync(${JSON.stringify(outside)}, 'deep', 'junction');`)] });
  assert.deepStrictEqual([read(outside, 'x.txt'), read(r.worktree, 'deep/x.txt')], ['theirs\n', 'ours\n']);
  assert.strictEqual(r.check_leftovers.kept, undefined, JSON.stringify(r.check_leftovers));
});

slow('nothing is put back in a tree the user made', async () => {
  const repo = repoOf(), br = into(), own = path.join(dir, `own-${n}`);
  const a = await work(repo, 'a.txt'), b = await work(repo, 'b.txt'), c = await work(repo, 'c.txt');
  const first = await orch.integration.merge({ task_ids: [a.id], into: br });
  await op.integration.remove({ id: first.id });
  git(repo, 'worktree', 'add', '-q', own, br);
  const r = await orch.integration.merge({ task_ids: [b.id], into: br, checks: [node("fs.writeFileSync('lock.json', 'two\\n'); fs.writeFileSync('new.txt', '1');")] });
  assert.deepStrictEqual([read(own, 'lock.json'), read(own, 'new.txt')], ['two\n', '1']);
  assert.deepStrictEqual(r.check_leftovers.kept.sort(), ['lock.json', 'new.txt']);
  const e = await rejectsCode(orch.integration.merge({ task_ids: [c.id], into: br }), 'E_PRECONDITION');
  assert.ok(e.message.includes(`the checks of integration ${r.id} left them`), e.message);
});

slow('a tree a check left in the middle of a merge is not touched', async () => {
  const repo = repoOf(), br = into();
  const a = await work(repo, 'a.txt');
  const midway = node(`const g = (...a) => require('child_process').spawnSync('git', a, { windowsHide: true });
    g('merge', '--no-commit', '--no-ff', ${JSON.stringify((await work(repo, 'other.txt')).worktree.branch)});`);
  const r = await orch.integration.merge({ task_ids: [a.id], into: br, checks: [midway] });
  assert.strictEqual(read(r.worktree, 'other.txt'), 'work\n');
  assert.match(r.check_leftovers.why, /merge or a rebase under way/);
});

slow('files left by the checks of a merge that a crash cut are told as that, on every call, and not as an open git merge', async () => {
  const repo = repoOf(), br = 'belay/integrate/left-4';
  const a = await work(repo, 'a.txt'), b = await work(repo, 'b.txt');
  const made = await orch.integration.merge({ task_ids: [a.id], into: br }); // makes the tree
  const r = await orch.integration.merge({ task_ids: [a.id], into: br }); // finds it
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(`${dir}/data/memory.db`);
  try { db.prepare("UPDATE integration SET state = 'abandoned' WHERE id = ?").run(r.id); } finally { db.close(); } // as the next merge closes a row whose process is gone
  write(r.worktree, 'dist.js', '1');
  let printed = null;
  for (let n2 = 0; n2 < 2; n2++) {
    const e = await rejectsCode(orch.integration.merge({ task_ids: [b.id], into: br }), 'E_PRECONDITION');
    assert.match(e.message, /its checks may have left them/);
    assert.doesNotMatch(e.message, /merge --abort/);
    printed = /\(belay (worktree remove --integration \S+ --force);/.exec(e.message)[1];
  }
  assert.ok(printed.includes(made.id), printed);
  // the command as it is printed, through the CLI's own module
  const out = await require('../../src/cli/cmd-worktree.cjs').run({ command: 'worktree', argv: printed.split(' ').slice(1), cwd: repo, dataDir: `${dir}/data`, dataDirGiven: true, json: true });
  assert.strictEqual(out.code, 0, out.text);
  assert.strictEqual(fs.existsSync(r.worktree), false);
});

test('the refusal stays whole where a plan step keeps 800 characters of it, and its end says what to do in a wake', () => {
  const { refusalText } = core('integration-policy.cjs');
  const tree = (i) => ({ ids: [`${'t'.repeat(62)}${i}`, `${'f'.repeat(62)}${i}`], path: `C:/${'p'.repeat(200)}${i}`, changes: Array.from({ length: 40 }, (_, k) => ({ path: `src/${'d'.repeat(90)}/${k}.snap`, untracked: k % 2 === 0 })) });
  for (const [work_, trees] of [[[], [tree(1)]], [[], [tree(1), tree(2), tree(3), tree(4)]], [['w1'], [tree(1)]]]) {
    const text = refusalText(work_, trees);
    assert.ok(text.length <= 780, `${text.length}: ${text}`);
    assert.match(text, /undo or commit those uncommitted changes, then integrate again$/);
  }
  for (const id of ['t1', 'u'.repeat(36), 'i'.repeat(64)]) {
    const wake = require('../../src/run/policy-wakes.cjs').textOf({ exception: 'E8', task_id: id, field: 'integrate', trigger: { table: 'task', id: 'r', seq: 1 }, detail: { step: 'integrate', error: `E_PRECONDITION: ${refusalText([], [tree(1)])}` }, seq: 1, key: 'k' });
    assert.match(wake, /undo or commit .*changes in its worktree|changes in its worktree .*undo or commit them/);
    assert.ok(Buffer.byteLength(wake) <= 206, wake);
  }
});

slow('changes left in a task\'s tree after its work was judged refuse the merge in true words, and committing them frees the merge without merging them', async () => {
  const repo = repoOf(), t = await work(repo, 'a.txt', { commands: [node("fs.writeFileSync('out.log', '1'); fs.writeFileSync('lock.json', 'two\\n');")] });
  const ask = () => orch.integration.merge({ task_ids: [t.id], into: 'belay/integrate/left-4' });
  const e = await rejectsCode(ask(), 'E_PRECONDITION');
  assert.match(e.message, /is committed.*"lock\.json" \(changed\), "out\.log" \(new\)/);
  assert.doesNotMatch(e.message, /delete/i, 'never advice that would remove a file of the work');
  assert.strictEqual(e.detail.dirty[0].judged_commit, git(t.worktree.path, 'rev-parse', 'HEAD'));
  assert.strictEqual(read(t.worktree.path, 'out.log'), '1', 'belay deletes nothing there');
  commit(t.worktree.path, 'keep the log');
  const r = await ask();
  assert.deepStrictEqual([r.state, r.merged[0].sha, fs.existsSync(path.join(r.worktree, 'a.txt'))], ['evaluated', e.detail.dirty[0].judged_commit, true]);
  assert.deepStrictEqual([git(r.worktree, 'ls-files', 'out.log'), git(r.worktree, 'show', 'HEAD:lock.json')], ['', 'one']);
});

slow('work that was judged uncommitted is still called uncommitted work', async () => {
  const t = await work(repoOf(), 'a.txt');
  const u = await orch.task.create({ spec: 'u', acceptance: { commands: [node('')] } });
  const w = (await op.task.worktreeCreate({ task_id: u.id, repo: t.worktree.repo })).worktree;
  write(w.path, 'u.txt', 'u\n');
  await orch.task.evaluate({ task_id: u.id });
  const e = await rejectsCode(orch.integration.merge({ task_ids: [u.id] }), 'E_PRECONDITION');
  assert.match(e.message, /uncommitted work behind.*commit it first$/);
});

test('a file an acceptance command leaves does not fail files_within_owned', async () => {
  const t = await work(repoOf(), 'a.txt', { commands: [node("fs.mkdirSync('dist'); fs.writeFileSync('dist/out.js', '1');")], files_within_owned: true });
  assert.strictEqual(t.state, 'done', JSON.stringify(t.results.checks));
  assert.deepStrictEqual(t.results.checks.map((c) => c.kind), ['command', 'files_within_owned']);
});
