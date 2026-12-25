'use strict';
require('../helpers/tmp.cjs');
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// first-commit.test.cjs — a user who follows belay's own advice to a first commit never commits the run store: the commands belay prints
// are run here with real git, and git is asked what it took. Also: a folder with no git is told what a build needs.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'src', 'cli', 'belay.cjs');
const FAKE = path.join(ROOT, 'tests', 'run', 'fakes', 'fake-claude.cjs');
const KEYWORD = { memory: { on_embedder_failure: 'keyword', project: 'p' } }; // no model is needed

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-firstcommit-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const write = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const belay = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, BELAY_MODEL_CACHE: path.join(os.tmpdir(), 'belay-no-models') } });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
const INIT = 'belay init --gitignore';
const ME = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };

// Types each command as the user would; a command this does not know fails the test.
function follow(dir, commands) {
  for (const c of commands) {
    if (c === INIT) assert.strictEqual(belay(dir, ['init', '--gitignore', '--no-fetch']).status, 0);
    else {
      assert.match(c, /^git (init$|add -A$|commit -m "first commit"$|rm )/);
      const r = spawnSync(c, { shell: true, cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...ME } }); // the text itself, as typed
      assert.strictEqual(r.status, 0, `${c}: ${r.stderr}`);
    }
  }
  return git(dir, 'ls-files').trim().split('\n');
}
const quoted = (text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const rowOf = (dir, args = []) => JSON.parse(belay(dir, ['doctor', '--json', ...args]).stdout).checks.find((c) => c.check === 'repository');

test('init in a folder without git lists the git steps, and following them leaves the store out', (t) => {
  const dir = tmp(t);
  write(dir, 'belay.config.json', JSON.stringify(KEYWORD));
  const j = JSON.parse(belay(dir, ['init', '--no-fetch', '--json']).stdout);
  assert.deepStrictEqual(j.next_commands, ['git init', 'git add -A', 'git commit -m "first commit"', 'belay run --interactive']);
  assert.match(fs.readFileSync(path.join(dir, '.belay', '.gitignore'), 'utf8'), /^\/\*$/m, 'not `*`: with that, a search started in a folder below .belay silently finds nothing');
  write(dir, '.belay/memory.db', 'private');
  assert.deepStrictEqual(follow(dir, j.next_commands.slice(0, -1)), ['belay.config.json']);
});

test('a store an older belay left with no ignore file: run, doctor and init each put belay init --gitignore before git add', (t) => {
  const dir = tmp(t);
  write(dir, 'belay.config.json', JSON.stringify(KEYWORD));
  write(dir, '.belay/memory.db', 'private');
  assert.deepStrictEqual(rowOf(dir).fix_commands.slice(0, 2), ['git init', INIT], 'doctor, before git init');
  git(dir, 'init', '-q');
  assert.strictEqual(JSON.parse(belay(dir, ['init', '--no-fetch', '--json']).stdout).next_commands[0], INIT);
  assert.strictEqual(rowOf(dir).fix_commands[0], INIT);
  const refused = belay(dir, ['run', '--interactive']);
  assert.strictEqual(refused.status, 2);
  assert.deepStrictEqual(follow(dir, quoted(refused.stderr.split('\n').find((l) => l.startsWith('belay run: ')) || refused.stderr)), ['.gitignore', 'belay.config.json']);
  assert.strictEqual(fs.existsSync(path.join(dir, '.belay', '.gitignore')), false, 'belay did not make that folder, so it writes nothing into it');
});

test('a store that was staged before is taken out of the index first, and init does not call it ignored', (t) => {
  const dir = tmp(t);
  write(dir, 'belay.config.json', JSON.stringify(KEYWORD));
  write(dir, '.belay/memory.db', 'private');
  git(dir, 'init', '-q'); git(dir, 'add', '-A');
  write(dir, '.belay/memory.db', 'private, and changed since'); // git rm refuses such a file without -f
  write(dir, '.gitignore', '.belay/\n');
  const j = JSON.parse(belay(dir, ['init', '--no-fetch', '--json']).stdout);
  assert.strictEqual(j.gitignore.action, 'tracked');
  const text = belay(dir, ['init', '--no-fetch']).stdout;
  assert.match(text, /git already holds files of \.belay\//);
  assert.doesNotMatch(text, /already ignored/);
  assert.deepStrictEqual(follow(dir, rowOf(dir).fix_commands), ['.gitignore', 'belay.config.json']);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.belay', 'memory.db'), 'utf8'), 'private, and changed since', 'the file itself stays');
});

test('the index is read in each format git writes, and one that is not read is never called clean', (t) => {
  const { holds } = require('../../src/cli/git-index.cjs');
  const { locate } = require('../../src/cli/repo-state.cjs');
  const dir = tmp(t);
  git(dir, 'init', '-q');
  const at = (rel) => holds(locate(dir), rel).state;
  assert.strictEqual(at('.belay'), 'no', 'no index file yet');
  for (const f of ['.belaz', 'a/b.txt', 'a/.belay/x', '.belay/memory.db', '.belay/workers/w1/stream.jsonl']) write(dir, f, f);
  git(dir, 'add', '-A');
  for (const v of ['2', '4']) {
    git(dir, 'update-index', '--index-version', v);
    assert.deepStrictEqual([at('.belay'), at('a/.belay'), at('.bela'), at('b')], ['yes', 'yes', 'no', 'no'], `version ${v}`);
  }
  git(dir, 'update-index', '--split-index');
  assert.strictEqual(at('.belay'), 'unknown');
});

test('an ignore rule counts only when git would follow it', () => {
  const { says } = require('../../src/cli/first-commit.cjs');
  const cases = [[['.belay/'], true], [[' .belay/'], null], [['.belay/', '!*/'], false], [['.belay/', '!.belay'], false], [['.belay/', '!.env.example'], true], [['.belay/*', '!memory.db'], false], [['!*', '/.belay/'], true]];
  for (const [lines, want] of cases) assert.strictEqual(says(lines, '.belay'), want, JSON.stringify(lines));
});

test('a data folder the user named gets no ignore file, and the advice names the line to add', (t) => {
  const dir = tmp(t);
  write(dir, 'belay.config.json', JSON.stringify(KEYWORD));
  assert.strictEqual(belay(dir, ['init', '--no-fetch', '--data', path.join(dir, 'store')]).status, 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'store')), []);
  git(dir, 'init', '-q');
  const said = rowOf(dir, ['--data', path.join(dir, 'store')]).evidence;
  assert.match(said, /First add the line store\/ to .*\.gitignore/);
  assert.match(said, /check with git status that store\/ is not listed/, 'a line that failed to be added is seen before the commit');
  assert.ok(!said.includes(INIT),'that command would name .belay, not this folder');
  write(dir, '.gitignore', 'dist/'); // its last line has no end
  const add = /in PowerShell: (Add-Content .*?)\), because/.exec(said)[1];
  assert.strictEqual(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', add], { cwd: dir, windowsHide: true }).status, 0);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^dist\/\r?\nstore\/\r?\n$/);
  assert.doesNotMatch(rowOf(dir, ['--data', path.join(dir, 'store')]).evidence, /add the line/);
});

test('belay run in a folder without git starts and warns once that nothing can be built; with the plan off it says nothing', (t) => {
  for (const [spec, times] of [[{}, 1], [{ policy: null }, 0]]) {
    const dir = tmp(t);
    write(dir, 'belay.config.json', JSON.stringify(KEYWORD));
    write(dir, 'belay-spec.json', JSON.stringify({ worktree: '.', mode: 'interactive', orchestrator_dir: 'orch', poll_ms: 300, startup_timeout_ms: 20000, ...spec }));
    const r = belay(dir, ['run', '--interactive']);
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    assert.strictEqual(r.stderr.split('is not in a git repository').length - 1, times, r.stderr);
    assert.ok(fs.existsSync(path.join(dir, '.belay', '.gitignore')), 'the run made the folder, so git leaves it out');
  }
});
