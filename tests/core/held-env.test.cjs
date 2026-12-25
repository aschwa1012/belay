'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// held-env.test.cjs — a check and a git hook run without the variables whose names look like secrets, unless pass_env names them, and a
// failure says which one was held back. Every name and value here is made up.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { makeRepo, git, write, commit } = require('./worktree-helpers.cjs');

const { runAcceptance } = core('evaluate.cjs');
const E = core('held-env.cjs');
const FC = core('failing-check.cjs');
const H = core('git-hooks.cjs');
const P = require('../../src/cli/pass-env.cjs');
const S = require('../../src/cli/cmd-settings.cjs');

const VALUE = 'made-up-value-1';
let dir, repo;
before(() => { dir = sandbox(); repo = makeRepo(dir); });
beforeEach(() => { process.env.ZZ_FAKE_API_KEY = VALUE; delete process.env.BELAY_PASS_ENV; });
after(() => { delete process.env.ZZ_FAKE_API_KEY; delete process.env.BELAY_PASS_ENV; cleanup(dir); });

const node = (code) => ({ argv: [process.execPath, '-e', code] });
const check = async (code) => (await runAcceptance({ commands: [node(code)] }, repo, []))[0];

test('the name list takes secrets and leaves settings, addresses and folders', () => {
  const secret = ['OPENAI_API_KEY', 'OPENAI_KEY_2', 'GH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'PGPASSWORD', 'MYSQL_PWD', 'SMTP_PASS', 'APIKEY', 'SECRET_KEY_BASE', 'GITHUB_PAT', 'npm_config_//registry.example/:_authToken', 'SLACK_WEBHOOK_URL'];
  const plain = ['PATH', 'PWD', 'OLDPWD', 'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'GITHUB_ACTIONS', 'E2E_BASE_URL', 'ANTHROPIC_MODEL', 'MAX_TOKENS', 'NEXT_PUBLIC_MAP_KEY', 'STRIPE_PUBLISHABLE_KEY', 'DATABASE_URL', 'MONKEY', 'SSH_AUTH_SOCK'];
  assert.deepStrictEqual(secret.filter((n) => !E.looksSecret(n)), []);
  assert.deepStrictEqual(plain.filter(E.looksSecret), []);
});

test('a check does not get a held variable, and gets it once pass_env names it', async () => {
  const has = 'process.exit(process.env.ZZ_FAKE_API_KEY ? 0 : 1)';
  assert.strictEqual((await check(has)).passed, false);
  process.env.BELAY_PASS_ENV = 'ZZ_FAKE_API_KEY';
  assert.strictEqual((await check(has)).passed, true);
});

test('a failed check that names a held variable, or whose project does, says what to set', async () => {
  const named = await check("console.log('ZZ_FAKE_API_KEY not set, skipping'); console.error('expected 41 to equal 42'); process.exit(1)");
  assert.match(named.detail.held_back, /belay settings pass_env ZZ_FAKE_API_KEY/);
  assert.match(FC.oneLine(FC.describe(named)), /\(stderr: expected 41 to equal 42.*\) \[belay held back ZZ_FAKE_API_KEY/, 'the real error and the variable are both on the line a wake shows');

  const silent = 'console.error("401"); process.exit(1)';
  assert.strictEqual((await check(silent)).detail.held_back, undefined, 'nothing links the failure to the variable');
  write(repo, 'client.js', 'module.exports = process.env.ZZ_FAKE_API_KEY;\n');
  commit(repo, 'client');
  git(repo, 'config', 'grep.lineNumber', 'true'); // a user's setting that changes what git grep prints
  const read = await check(silent);
  assert.match(read.detail.held_back, /belay settings pass_env ZZ_FAKE_API_KEY/);
  assert.strictEqual(read.detail.stderr_tail.trim(), '401', 'the check\'s own last line stays the last line');
  assert.ok(!JSON.stringify([named, read]).includes(VALUE));
  assert.match((await P.startLines({ defaults: { types: {}, surface: 'locked' }, dir: repo })).join('\n'), /pass_env ZZ_FAKE_API_KEY/);
});

test('a git hook does not get a held variable, and its failure says what to set', async () => {
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\n[ -n "$ZZ_FAKE_API_KEY" ] && exit 0\necho "ZZ_FAKE_API_KEY: missing" >&2\nexit 1\n', { mode: 0o755 });
  const go = () => H.runTraced(repo, ['commit', '--allow-empty', '-m', 'x']);
  const r = await go();
  assert.strictEqual(r.ok, false);
  assert.match(r.stderr_tail, /belay settings pass_env ZZ_FAKE_API_KEY/);
  process.env.BELAY_PASS_ENV = 'ZZ_FAKE_API_KEY';
  assert.strictEqual((await go()).ok, true);
});

test('pass_env is written as a list, reaches the environment, and a value given for a name is refused without being repeated', async () => {
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
  const set = (v) => S.run({ argv: ['pass_env', v], cwd });
  assert.strictEqual((await set('ZZ_FAKE_API_KEY ZZ_OTHER_TOKEN')).code, 0, 'as npm\'s belay.ps1 passes A,B on');
  const file = path.join(cwd, 'belay.config.json').replace(/\\/g, '/');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(config, { pass_env: ['ZZ_FAKE_API_KEY', 'ZZ_OTHER_TOKEN'] });

  const env = { BELAY_PASS_ENV: 'ZZ_STALE_KEY' };
  assert.strictEqual(P.exportFrom({ config, path: file }, env), null);
  assert.strictEqual(env.BELAY_PASS_ENV, 'ZZ_FAKE_API_KEY,ZZ_OTHER_TOKEN');

  const bad = await set(`ZZ_FAKE_API_KEY=${VALUE}`);
  assert.strictEqual(bad.code, 2);
  assert.ok(!JSON.stringify(bad).includes(VALUE));
});
