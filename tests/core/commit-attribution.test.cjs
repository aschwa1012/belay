'use strict';
// commit-attribution.test.cjs — no Co-Authored-By trailer and no "Generated with" line on a commit: belay's launch settings turn
// Claude Code's attribution off (attribution.commit/pr empty and the deprecated includeCoAuthoredBy false), and task.evaluate fails a
// hand-back whose commits (base..HEAD of its tree) carry such a line, unless the run allows them. Real core, throwaway repositories.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, HANG_GUARD_MS } = require('./worktree-helpers.cjs'); // a longer hang guard than the runner's 60 s, for the tests over real git
const CM = require('../../src/core/commit-messages.cjs');

const { openCore } = core('index.cjs');
const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const TRAILER = 'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>';
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });

const cleanups = [];
after(async () => { for (const f of cleanups.reverse()) await f(); });
async function run(attach = {}) {
  const dir = sandbox();
  const repo = makeRepo(dir);
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  cleanups.push(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });
  return { orch, repo };
}
async function work(orch, repo, id, message) {
  const t = await orch.task.create({ id, spec: `work ${id}`, acceptance: OK });
  const w = (await orch.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  fs.writeFileSync(`${w.path}/${id}.txt`, 'x\n');
  git(w.path, 'add', '-A');
  const c = git(w.path, 'commit', '-q', '-m', message);
  assert.strictEqual(c.status, 0, c.stderr);
  return w;
}

test('the lines that count: any case, a trailer or the generated-with line, and nothing else', () => {
  assert.strictEqual(CM.linesIn(`subject\n\nbody\n\n${TRAILER}`).length, 1);
  assert.strictEqual(CM.linesIn('x\n\nco-authored-by: A <a@b>').length, 1);
  assert.strictEqual(CM.linesIn('x\n\nCO-AUTHORED-BY : A <a@b>').length, 1);
  assert.strictEqual(CM.linesIn('x\n\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)')[0].kind, 'generated-with');
  assert.deepStrictEqual(CM.linesIn('test: refuse Generated with Claude Code lines in hand-backs'), [], 'a subject that mentions the footer is not the footer');
  assert.strictEqual(CM.linesIn('x\n\n  Generated with [Claude Code]').length, 1);
  assert.deepStrictEqual(CM.linesIn('test: handle the co-authored-by header in the parser\n\nGenerated code is checked by hand.'), [], 'a mention is not a trailer');
});

test('a hand-back whose commit carries the trailer fails, naming the commit and the way out; a rewritten message passes', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  const w = await work(orch, repo, 'ca1', `add the file\n\n${TRAILER}`);
  const bad = await orch.task.evaluate({ task_id: 'ca1' });
  assert.notStrictEqual(bad.state, 'done');
  const c = bad.results.checks.find((k) => k.kind === 'commit_messages');
  assert.ok(c && c.passed === false && c.executable === true, JSON.stringify(bad.results.checks.map((k) => k.kind)));
  assert.match(c.detail.reason, /Co-Authored-By or "Generated with" line/);
  assert.match(c.detail.reason, /Rewrite that commit message without such lines\. For the last commit alone: git commit --amend -m .*For several: git rebase --rebase-merges [0-9a-f]{12} --exec/);
  assert.doesNotMatch(c.detail.reason.replace('never git rebase -i', ''), /rebase -i/);
  assert.match(c.detail.reason, /allow_commit_attribution: true/);
  assert.strictEqual(c.detail.commits.length, 1);
  assert.strictEqual(c.detail.commits[0].sha, git(w.path, 'rev-parse', 'HEAD').stdout.trim());
  assert.strictEqual(c.detail.commits[0].subject, 'add the file');
  assert.strictEqual(bad.results.checks[0].passed, true, 'the commands passed: this check alone failed it');
  assert.strictEqual(git(w.path, 'commit', '--amend', '-q', '-m', 'add the file').status, 0);
  const good = await orch.task.evaluate({ task_id: 'ca1' });
  assert.strictEqual(good.state, 'done', JSON.stringify(good.results.checks));
  assert.ok(!good.results.checks.some((k) => k.kind === 'commit_messages'), 'a pass adds no check');
  assert.deepStrictEqual([good.results.commit_messages.checked, good.results.commit_messages.base_sha === w.base_sha], [1, true], 'the pass is a fact on the results');
});

test('only the task\'s own commits are read: one before its base is not its', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  git(repo, 'commit', '--allow-empty', '-q', '-m', `older\n\n${TRAILER}`);
  await work(orch, repo, 'ca2', 'clean work');
  const e = await orch.task.evaluate({ task_id: 'ca2' });
  assert.strictEqual(e.state, 'done', JSON.stringify(e.results.checks));
});

test('a run that allows such lines is not checked', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run({ allow_commit_attribution: true });
  await work(orch, repo, 'ca3', `with a trailer\n\n${TRAILER}`);
  const e = await orch.task.evaluate({ task_id: 'ca3' });
  assert.strictEqual(e.state, 'done');
  assert.ok(!('commit_messages' in e.results));
  assert.strictEqual((await orch.run.get({})).run.allow_commit_attribution, 1);
});

test('the lever must be a boolean, and is off unless the spec says true', { timeout: HANG_GUARD_MS }, async () => {
  const { orch } = await run();
  assert.ok(!(await orch.run.get({})).run.allow_commit_attribution);
  await assert.rejects(orch.run.attach({ adapter_pid: process.pid, allow_commit_attribution: 'yes' }), (e) => e.code === 'E_ARGS');
  const { parseLevers } = require('../../src/cli/run-levers.cjs');
  assert.strictEqual(parseLevers({}).allow_commit_attribution, undefined);
  assert.strictEqual(parseLevers({ allow_commit_attribution: true }).allow_commit_attribution, true);
  assert.ok(parseLevers({ allow_commit_attribution: 'yes' }).error);
});

test('every launch settings file turns attribution off, whatever else it carries', () => {
  const L = require('../../src/run/launch.cjs');
  const off = { attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false };
  for (const s of [L.workerSettings([]), L.workerSettings(['p@m'], { cwd: 'C:/a/wt' }), L.workerSettings([], { cwd: 'C:/a/wt' })]) {
    assert.deepStrictEqual({ attribution: s.attribution, includeCoAuthoredBy: s.includeCoAuthoredBy }, off);
  }
  // The orchestrator (headless) and the interactive launcher write their files through the same function (launch.cjs).
  const src = fs.readFileSync(require.resolve('../../src/run/launch.cjs'), 'utf8');
  assert.strictEqual((src.match(/\.\.\.workerSettings\(/g) || []).length, 2, 'the worker file and the orchestrator file');
});

test('a run that allows attribution writes the user\'s own attribution keys, or none, never belay\'s block', () => {
  const L = require('../../src/run/launch.cjs');
  const os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-'));
  try {
    const written = (name, content) => {
      const user = path.join(dir, name + '.json');
      fs.writeFileSync(user, content);
      const r = L.writeWorkerFiles({ dir: path.join(dir, name), workerId: 'w', runId: 'r', dataDir: dir, mcpPath: 'x', settingsPath: user, allowAttribution: true });
      return JSON.parse(fs.readFileSync(r.settingsPath, 'utf8'));
    };
    const off = written('off', JSON.stringify({ attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false, enabledPlugins: { 'p@m': true } }));
    assert.deepStrictEqual({ a: off.attribution, c: off.includeCoAuthoredBy, p: off.enabledPlugins }, { a: { commit: '', pr: '' }, c: false, p: { 'p@m': false, 'claude-platform@builtin': false } });
    assert.deepStrictEqual(written('own', JSON.stringify({ attribution: { commit: 'mine', pr: 'mine' } })).attribution, { commit: 'mine', pr: 'mine' });
    const none = written('none', '{}');
    assert.ok(!('attribution' in none) && !('includeCoAuthoredBy' in none));
    assert.deepStrictEqual(written('bad', '{ not json').attribution, { commit: '', pr: '' }); // unreadable: the safe side
    const wrong = written('wrong', JSON.stringify({ attribution: 'x', includeCoAuthoredBy: 'yes' })); // malformed: the same safe side
    assert.deepStrictEqual({ a: wrong.attribution, c: wrong.includeCoAuthoredBy }, { a: { commit: '', pr: '' }, c: false });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('belay\'s own hand-back commit for a Codex worker is the summary\'s first line and nothing else', () => {
  const { subjectOf } = require('../../src/run/handback-commit.cjs');
  const m = subjectOf({ handoff: { result: { summary: 'add the retry\n\nlonger text' } } }, 'cx1');
  assert.strictEqual(m, 'add the retry');
  assert.deepStrictEqual(CM.linesIn(m), []);
  assert.strictEqual(subjectOf({}, 'cx1'), 'codex worker cx1: hand-back');
});

test('commits merged in from an integration branch are not the task\'s: a clean task passes, its own trailer still fails', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  const w = await work(orch, repo, 'ca4', 'clean work');
  // Another task's commit with a trailer is on the run's integration branch, merged by belay (a forced merge here: its own evaluation was red), so the
  // integration row records the head. The branch is trusted because it is where belay left it.
  const runId = (await orch.task.get({ task_id: 'ca4' })).run_id, IB = `belay/integrate/${runId}`;
  await work(orch, repo, 'ca4o', `other work\n\n${TRAILER}`);
  assert.notStrictEqual((await orch.task.evaluate({ task_id: 'ca4o' })).state, 'done');
  const landed = await orch.integration.merge({ task_ids: ['ca4o'], force: true, reason: 'the trailer is the premise of this test' });
  assert.strictEqual(landed.state === 'evaluated' || landed.state === 'merged', true, JSON.stringify(landed.state));
  const m = git(w.path, 'merge', '--no-edit', IB);
  assert.strictEqual(m.status, 0, m.stderr);
  const e = await orch.task.evaluate({ task_id: 'ca4' });
  assert.strictEqual(e.state, 'done', JSON.stringify(e.results.checks));
  assert.strictEqual(e.results.commit_messages.checked >= 1, true);
  const w2 = await work(orch, repo, 'ca5', `own work\n\n${TRAILER}`);
  git(w2.path, 'merge', '--no-edit', IB);
  const bad = await orch.task.evaluate({ task_id: 'ca5' });
  const c = bad.results.checks.find((k) => k.kind === 'commit_messages');
  assert.ok(c && c.detail.commits.length === 1 && c.detail.commits[0].subject === 'own work', 'only its own commit');
});

test('a task with only a handoff criterion is judged too: a trailer opens it, and a pass cannot make a criteria-less task done', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  const mk = async (id, message, acceptance) => {
    const t = await orch.task.create({ id, spec: id, ...(acceptance ? { acceptance } : {}) });
    const w = (await orch.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    fs.writeFileSync(`${w.path}/${id}.txt`, 'x\n');
    git(w.path, 'add', '-A');
    assert.strictEqual(git(w.path, 'commit', '-q', '-m', message).status, 0);
    return w;
  };
  await mk('ca6', `docs\n\n${TRAILER}`, { handoff: { required: ['summary'] } });
  const e1 = await orch.task.evaluate({ task_id: 'ca6' });
  assert.ok(e1.results.checks.some((k) => k.kind === 'commit_messages' && k.passed === false), JSON.stringify(e1.results.checks.map((k) => k.kind)));
  assert.notStrictEqual(e1.state, 'done');
  await mk('ca7', 'docs, clean', null);
  const e2 = await orch.task.evaluate({ task_id: 'ca7' });
  assert.notStrictEqual(e2.state, 'done', 'a clean task with no criteria is still not done');
  assert.deepStrictEqual(e2.results.checks, []);
});

test('a tree with no recorded base is not judged', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  git(repo, 'commit', '--allow-empty', '-q', '-m', `already on the branch\n\n${TRAILER}`);
  await orch.task.create({ id: 'ca8', spec: 'main checkout', acceptance: OK });
  const e = await orch.task.evaluate({ task_id: 'ca8', worktree: repo });
  assert.strictEqual(e.state, 'done', 'no recorded base: the default base would blame the history of the branch');
  assert.ok(!('commit_messages' in e.results));
});

test('the printed rewrite keeps merges and rewrites only flagged commits, and says what to do for a message that is only the trailer', () => {
  const t = CM.remedy('0123456789abcdef', 2);
  assert.match(t, /git rebase --rebase-merges 0123456789ab --exec "if git log -1 --format=%B \| LC_ALL=C grep -qiE '/);
  assert.match(t, /; fi" \(no editor is needed; never git rebase -i\)/);
  assert.match(t, /If a message is only the trailer, .*git commit --amend -m "<a subject>" and then git rebase --continue/);
  assert.match(t, /For the last commit alone: git commit --amend -m/);
  assert.doesNotMatch(t.replace('never git rebase -i', ''), /rebase -i/);
});

const BASH = 'C:/Program Files/Git/bin/bash.exe';
function bashRepo() {
  const dir = sandbox();
  const sh = (cmd) => spawnSync(BASH, ['-c', cmd], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.strictEqual(sh('git init -q -b main && git config user.email a@b && git config user.name n && echo 0 > f && git add . && git commit -qm base').status, 0);
  return { dir, sh, base: sh('git rev-parse HEAD').stdout.trim() };
}
const rewriteCmd = (base) => CM.remedy(base, 2).match(/git rebase .*? \(no editor/)[0].replace(/ \(no editor$/, '');

test('the rewrite works in Git Bash with no editor, for both kinds of line, and keeps a merge and the merged commit\'s sha', { skip: !fs.existsSync(BASH) && 'needs Git Bash' }, () => {
  const { dir, sh, base } = bashRepo();
  try {
    fs.writeFileSync(`${dir}/m1.txt`, `first\n\nbody\n\n${TRAILER}\n`);
    fs.writeFileSync(`${dir}/m2.txt`, 'second\n\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)\n\nco-authored-by: X <x@y>\n');
    assert.strictEqual(sh('git checkout -q -b side && echo s > s && git add s && git commit -qm "side work" && git checkout -q main && git checkout -q -b task').status, 0);
    const side = sh('git rev-parse side').stdout.trim();
    assert.strictEqual(sh('echo 1 > a && git add a && git commit -q -F m1.txt && git merge -q --no-edit side && echo 2 > b && git add b && git commit -q -F m2.txt').status, 0);
    const r = sh(rewriteCmd(base));
    assert.strictEqual(r.status, 0, r.stderr);
    const log = sh('git log --format=%B').stdout;
    assert.deepStrictEqual(CM.linesIn(log), []);
    assert.match(log, /first\n\nbody/);
    assert.match(log, /second/);
    assert.strictEqual(sh('git rev-list --merges --count HEAD').stdout.trim(), '1', 'the merge is kept');
    assert.strictEqual(sh(`git merge-base --is-ancestor ${side} HEAD`).status, 0, 'the merged commit keeps its sha');
  } finally { cleanup(dir); }
});

test('a message that is only the trailer stops the rebase there, and the printed way out finishes it', { skip: !fs.existsSync(BASH) && 'needs Git Bash' }, () => {
  const { dir, sh, base } = bashRepo();
  try {
    fs.writeFileSync(`${dir}/only.txt`, `${TRAILER}\n`);
    assert.strictEqual(sh('echo 1 > a && git add a && git commit -q --allow-empty-message -F only.txt && echo 2 > b && git add b && git commit -q -m "two" -m "Co-authored-by: Y <y@z>"').status, 0);
    const r = sh(rewriteCmd(base));
    assert.notStrictEqual(r.status, 0, 'it stops on the empty message, as the text says');
    assert.strictEqual(sh('git commit -q --amend -m "add a" && git rebase --continue').status, 0);
    const log = sh('git log --format=%B').stdout;
    assert.deepStrictEqual(CM.linesIn(log), []);
    assert.match(log, /add a/);
    assert.match(log, /two/);
  } finally { cleanup(dir); }
});

test('only this run\'s integration branch hides commits: a branch a worker makes under belay/integrate/ does not', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  const w = await work(orch, repo, 'ca9', `own work\n\n${TRAILER}`);
  assert.strictEqual(git(w.path, 'branch', 'belay/integrate/anything', 'HEAD').status, 0);
  const bad = await orch.task.evaluate({ task_id: 'ca9' });
  assert.ok(bad.results.checks.some((k) => k.kind === 'commit_messages' && k.passed === false), 'a worker-made branch hides nothing');
  const run_id = bad.run_id;
  // The run's own branch moved over the worker's commits is not where belay left it (no integration row records that head): it hides nothing, and the evaluation says so.
  assert.strictEqual(git(w.path, 'branch', `belay/integrate/${run_id}`, 'HEAD').status, 0);
  const moved = await orch.task.evaluate({ task_id: 'ca9' });
  assert.ok(moved.results.checks.some((k) => k.kind === 'commit_messages' && k.passed === false), 'a branch moved over its own commits hides nothing');
  assert.strictEqual(moved.results.integration_anomaly, undefined, 'a run with no integration row has nothing belay left to compare it with (no git call is spent)');
});

test('a log past the output limit is not a silent pass: a check that could not judge, which does not pass and does not make the task done', { timeout: HANG_GUARD_MS }, async () => {
  const { orch, repo } = await run();
  await work(orch, repo, 'ca10', `a long message\n\n${'filler line of text\n'.repeat(40)}`);
  const was = [process.env.BELAY_TEST_SEAMS, process.env.BELAY_COMMIT_LOG_TAIL];
  process.env.BELAY_TEST_SEAMS = '1'; process.env.BELAY_COMMIT_LOG_TAIL = '200';
  try {
    const e = await orch.task.evaluate({ task_id: 'ca10' });
    const c = e.results.checks.find((k) => k.kind === 'commit_messages');
    assert.ok(c, 'the evaluation shows it');
    assert.deepStrictEqual([c.executable, c.passed], [false, false], 'as files_within_owned does when it cannot know the set whole');
    assert.match(c.detail.reason, /^commit messages not judged: git log listed more than 200 bytes of commit messages, so they are not known whole$/);
    assert.notStrictEqual(e.state, 'done');
    assert.ok(!('commit_messages' in e.results), 'and no pass fact is left beside it');
  } finally {
    for (const [k, v] of [['BELAY_TEST_SEAMS', was[0]], ['BELAY_COMMIT_LOG_TAIL', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const again = await orch.task.evaluate({ task_id: 'ca10' });
  assert.strictEqual(again.state, 'done', 'within the limit it is judged and passes');
});
