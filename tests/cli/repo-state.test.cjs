'use strict';
require('../helpers/tmp.cjs');
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// repo-state.test.cjs — a fresh `git init` with no commit is not "ready to run": belay cuts each worker's tree from a commit, so doctor, init
// and `belay run` all say so up front. Real git repositories in temp folders. Also the bound on the transcript a receipt prices.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { repoState, NO_COMMIT_MESSAGE } = require('../../src/cli/repo-state.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const fwd = (p) => String(p).split(path.sep).join('/');
const tmp = (t) => { const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-repo-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
const belay = (cwd, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, BELAY_MODEL_CACHE: `${cwd}/.cache`, ...env } });

test('repoState reads the files of .git: no repository, no commit, a branch with a commit, a detached HEAD, a linked worktree', (t) => {
  const d = tmp(t);
  assert.strictEqual(repoState(d).state, 'no_git');
  git(d, 'init', '-q');
  assert.strictEqual(repoState(d).state, 'no_commit');
  fs.writeFileSync(`${d}/a.txt`, 'a');
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'first');
  assert.strictEqual(repoState(d).state, 'branch');
  fs.mkdirSync(`${d}/sub`);
  assert.strictEqual(repoState(`${d}/sub`).state, 'branch', 'found from a subfolder');
  git(d, 'worktree', 'add', '-q', '-b', 'other', `${d}-wt`);
  t.after(() => fs.rmSync(`${d}-wt`, { recursive: true, force: true }));
  assert.strictEqual(repoState(`${d}-wt`).state, 'branch', 'a linked worktree reads the common refs');
  git(d, 'checkout', '-q', '--detach');
  const det = repoState(d);
  assert.strictEqual(det.state, 'detached'); assert.match(det.sha, /^[0-9a-f]{40}$/);
  git(d, 'pack-refs', '--all');
  git(d, 'checkout', '-q', 'master', '-f'); // packed refs: the branch has no loose file now
  assert.strictEqual(repoState(d).state, 'branch');
});

test('a fresh git init with no commit: doctor does not say ready, init names the commit first, and belay run refuses up front', (t) => {
  const d = tmp(t);
  git(d, 'init', '-q');
  const init = belay(d, ['init', '--no-fetch']);
  assert.strictEqual(init.status, 0, init.stderr);
  assert.match(init.stdout, /\nnext: git add -A {3}\(the repository has no commit yet: belay cuts each worker's tree from a commit\)\nthen: git commit -m "first commit"\nthen: (belay embedder fetch|belay run --interactive)/);
  assert.deepStrictEqual(JSON.parse(belay(d, ['init', '--no-fetch', '--json']).stdout).next_commands.slice(0, 2), ['git add -A', 'git commit -m "first commit"']);
  const doc = belay(d, ['doctor']);
  assert.match(doc.stdout, /^not ready to run: .*repository/);
  const row = JSON.parse(belay(d, ['doctor', '--json']).stdout).checks.find((c) => c.check === 'repository');
  assert.strictEqual(row.verdict, 'error');
  assert.ok(row.evidence.startsWith(NO_COMMIT_MESSAGE));
  const before = fs.readdirSync(d).sort();
  const run = belay(d, ['run', '--interactive']);
  assert.strictEqual(run.status, 2);
  assert.ok(run.stderr.includes("belay run: the repository has no commit yet: belay cuts each worker's tree from a commit. Make a first commit (`git add -A`, then `git commit -m \"first commit\"`) and run again"), run.stderr);
  assert.deepStrictEqual(fs.readdirSync(d).sort(), before, 'the refusal created nothing');
  // after the commit, the repository row is ok and the run starts
  fs.writeFileSync(`${d}/.gitignore`, '.belay/\n.cache/\n');
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'first commit');
  assert.strictEqual(JSON.parse(belay(d, ['doctor', '--json']).stdout).checks.find((c) => c.check === 'repository').verdict, 'ok');
  assert.doesNotMatch(belay(d, ['init', '--no-fetch']).stdout, /git add -A/);
  assert.strictEqual(belay(d, ['run', '--interactive', '--json', '--data', `${d}/.belay`]).status, 0);
});

test('the neighbours: not a git repository and a detached HEAD are not refused; a spec worktree with no commit is', (t) => {
  const none = tmp(t);
  assert.strictEqual(belay(none, ['init', '--no-fetch']).status, 0);
  const row = JSON.parse(belay(none, ['doctor', '--json']).stdout).checks.find((c) => c.check === 'repository');
  assert.deepStrictEqual([row.verdict, row.state], ['ok', 'no_git']);
  const det = tmp(t);
  git(det, 'init', '-q'); fs.writeFileSync(`${det}/a`, 'a'); git(det, 'add', '-A'); git(det, 'commit', '-q', '-m', 'c'); git(det, 'checkout', '-q', '--detach');
  const r2 = JSON.parse(belay(det, ['doctor', '--json']).stdout).checks.find((c) => c.check === 'repository');
  assert.deepStrictEqual([r2.verdict, r2.state], ['ok', 'detached']);
  const empty = tmp(t);
  git(empty, 'init', '-q'); fs.mkdirSync(`${empty}/wt`);
  fs.writeFileSync(`${empty}/spec.json`, JSON.stringify({ worktree: 'wt', mode: 'interactive' }));
  const r3 = belay(empty, ['run', 'spec.json']);
  assert.strictEqual(r3.status, 2); assert.match(r3.stderr, /the repository has no commit yet/);
});

test('a receipt prices at most the last 32 MB of a transcript and says the figure is a lower bound', (t) => {
  const TU = require('../../src/cli/transcript-usage.cjs');
  const d = tmp(t);
  const f = `${d}/projects/p/s.jsonl`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const msg = (i) => `${JSON.stringify({ type: 'assistant', message: { id: `m${i}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'y'.repeat(500) }], usage: { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`;
  fs.writeFileSync(f, Array.from({ length: 200 }, (_, i) => msg(i)).join(''));
  const whole = TU.readUsage(f, undefined, { projectsRoot: `${d}/projects` });
  const size = fs.statSync(f).size;
  const part = TU.readUsage(f, undefined, { projectsRoot: `${d}/projects`, maxBytes: Math.floor(size / 4) });
  assert.strictEqual(whole.tail_only, false); assert.strictEqual(whole.messages, 200);
  assert.strictEqual(part.tail_only, true);
  assert.ok(part.messages > 0 && part.messages < 80, `${part.messages} messages`);
  assert.ok(part.cost_usd > 0 && part.cost_usd < whole.cost_usd);
});
