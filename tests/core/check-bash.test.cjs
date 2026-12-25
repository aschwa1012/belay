'use strict';
// check-bash.test.cjs — a check whose `bash` would be Windows' Linux launcher runs Git's bash. A folder named as the Store's alias
// folder, holding a bash.exe that is no program, plays the launcher: no machine's Linux is started.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { core, sandbox, cleanup } = require('./helpers.cjs');

const { runAcceptance } = core('evaluate.cjs');
const CE = core('check-env.cjs');
const WIN = process.platform === 'win32';
const gitRoot = WIN ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), '../../..') : '';
const GIT_BIN = path.join(gitRoot, 'bin');
const skip = !WIN ? 'Windows only' : !fs.existsSync(path.join(GIT_BIN, 'bash.exe')) && 'needs a Git with bash';

const PATH_WAS = process.env.PATH;
let dir, apps;
before(() => {
  dir = sandbox();
  apps = path.join(dir, 'Microsoft', 'WindowsApps');
  fs.mkdirSync(apps, { recursive: true });
  fs.writeFileSync(path.join(apps, 'bash.exe'), 'not a program');
  process.env.NODE_COMPILE_CACHE = path.join(dir, 'node-compile-cache'); // npm's, which would otherwise stay in the temp folder
});
after(() => { process.env.PATH = PATH_WAS; delete process.env.NODE_COMPILE_CACHE; cleanup(dir); });

test('with the Linux launcher first on PATH, bash in a check and in an npm script is Git\'s, and the record names that one', { skip }, async () => {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { t: 'bash t.sh' } }));
  fs.writeFileSync(path.join(dir, 't.sh'), 'test "$(printf "a\\nb\\n" | tail -1)" = b\n');
  process.env.PATH = `${apps};${PATH_WAS}`;
  const commands = [{ argv: ['bash', 't.sh'] }, { argv: ['npm', 'run', 't'] }];
  const checks = await runAcceptance({ commands }, dir, []);
  assert.deepStrictEqual(checks.map((c) => c.passed), [true, true], JSON.stringify(checks));

  const store = { db: { prepare: () => ({ get: () => ({ value: 's' }) }) } };
  const list = [{ argv: ['bash', 't.sh'], cwd: dir }];
  const got = await CE.forCommands(store, list);
  const want = await CE.capture(list, { salt: 's', env: { ...process.env, PATH: `${GIT_BIN};${process.env.PATH}` } });
  assert.strictEqual(got.inputs['bin:bash'], want.inputs['bin:bash']);
});

test('another bash first on PATH leaves the environment of checks alone', { skip }, async () => {
  const own = path.join(dir, 'own');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'bash.exe'), 'not a program');
  process.env.PATH = `${own};${apps};${PATH_WAS}`;
  const { env } = await core('check-bash.cjs').checkEnv();
  assert.strictEqual(env[Object.keys(env).find((k) => /^path$/i.test(k))], process.env.PATH); // the PATH only: a failure prints what is compared
});

test('with a Git that has no bash, a check the launcher fails names the cause', { skip: !WIN && 'Windows only' }, async () => {
  const git = path.join(dir, 'git');
  fs.mkdirSync(git);
  fs.writeFileSync(path.join(git, 'git.exe'), 'not a program');
  process.env.PATH = `${apps};${git}`;
  // The second command says what the launcher says when the Linux it starts has no bash.
  const said = "console.error('execvpe(/bin/bash) failed: No such file or directory'); process.exit(1)";
  const checks = await runAcceptance({ commands: [{ argv: ['bash', '-c', 'exit 0'] }, { argv: [process.execPath, '-e', said] }, { argv: [process.execPath, '-e', 'process.exit(1)'] }] }, dir, []);
  assert.deepStrictEqual(checks.map((c) => /Linux launcher/.test(c.detail.stderr_tail)), [true, true, false], JSON.stringify(checks));
});
