'use strict';
require('../helpers/tmp.cjs');
// pass-env-agents.test.cjs — the variables pass_env names reach an agent, never one that decides who pays, and belay run names the MCP servers
// that read one an agent will not get. Every name and value here is made up; only names are compared, so a failure prints no environment.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildEnv } = require('../../src/run/env.cjs');
const { missing } = require('../../src/run/mcp-env.cjs');
const { note } = require('../../src/core/held-env.cjs');
const { startLines } = require('../../src/cli/pass-env.cjs');

const PASS = { types: {}, surface: 'pass' };
let root, home, dir;
const put = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v)); };
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-env-')).replace(/\\/g, '/');
  home = `${root}/home`; dir = `${root}/proj`;
  const http = (name) => ({ type: 'http', url: 'https://example.invalid', headers: { Authorization: `Bearer \${${name}}` } });
  put(`${home}/.claude.json`, { mcpServers: { github: http('ZZ_PAT'), inline: { command: 'x', env: { K: 'made-up-value-1' } }, model: http('ANTHROPIC_API_KEY'), off: http('ZZ_OFF') }, projects: { [dir]: { mcpServers: { local: http('ZZ_LOCAL') }, disabledMcpServers: ['off', 'plugin:on:stopped'] } } });
  put(`${dir}/.mcp.json`, { mcpServers: { db: { command: 'x', args: ['${ZZ_DB_URL:-none}', '${ZZ_UNSET}', '${ZZ_IN_SETTINGS}'] } } });
  put(`${home}/.claude/settings.json`, { env: { ZZ_IN_SETTINGS: 'x' }, enabledPlugins: { 'on@m': true, 'quiet@m': false } });
  put(`${home}/.claude/plugins/installed_plugins.json`, { version: 2, plugins: { 'on@m': [{ scope: 'user', installPath: `${root}/on` }], 'quiet@m': [{ scope: 'user', installPath: `${root}/quiet` }] } });
  put(`${root}/on/.mcp.json`, { plug: http('ZZ_PLUG'), stopped: http('ZZ_OFF'), own: { command: '${CLAUDE_PLUGIN_ROOT}/x', args: ['${PWD}', '${OLDPWD}'] } });
  put(`${root}/quiet/.mcp.json`, { quiet: http('ZZ_QUIET') });
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const shell = (extra = {}) => ({ PATH: 'x', ...Object.fromEntries(['ZZ_PAT', 'ZZ_LOCAL', 'ZZ_DB_URL', 'ZZ_IN_SETTINGS', 'ZZ_PLUG', 'ZZ_QUIET', 'ZZ_OFF', 'ANTHROPIC_API_KEY', 'PWD', 'OLDPWD', 'CLAUDE_PLUGIN_ROOT'].map((n) => [n, 'made-up-value-2'])), ...extra });
const names = (env, defaults = PASS) => missing({ defaults, dir, env, home }).map((m) => `${m.server}:${m.name}`).sort();

test('pass_env gives a named variable to an agent, and never one that decides who pays or belongs to a session', () => {
  const never = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_SESSION_ATTENDED', 'CODEX_API_KEY'];
  const all = ['ZZ_PAT', 'OPENAI_API_KEY', ...never];
  const base = { ...Object.fromEntries(all.map((n) => [n, 'made-up-value-3'])), ZZ_OTHER_KEY: 'made-up-value-4', BELAY_PASS_ENV: all.join(',') };
  const got = (substrate) => Object.keys(buildEnv(base, { substrate })).filter((n) => n in base && n !== 'BELAY_PASS_ENV').sort();
  assert.deepStrictEqual(got('claude-code'), ['OPENAI_API_KEY', 'ZZ_PAT']);
  assert.deepStrictEqual(got('codex'), ['ZZ_PAT']);
});

test('the servers that read a variable an agent will not get are found in the user, project and plugin configuration', () => {
  assert.deepStrictEqual(names(shell()), ['db:ZZ_DB_URL', 'github:ZZ_PAT', 'local:ZZ_LOCAL', 'model:ANTHROPIC_API_KEY', 'plugin:on:plug:ZZ_PLUG']);
  const orchestratorOnly = { surface: 'locked', types: { orchestrator: { worker_surface: 'pass', exclude: { mcp_servers: ['github', 'db', 'model'], plugins: ['on'] } } } };
  assert.deepStrictEqual(names(shell(), orchestratorOnly), ['local:ZZ_LOCAL'], 'what the only pass-mode agent leaves out is not named');
  assert.deepStrictEqual(names(shell({ BELAY_PASS_ENV: 'ZZ_PAT,ZZ_DB_URL,ZZ_LOCAL,ZZ_PLUG' })), ['model:ANTHROPIC_API_KEY']);
  assert.deepStrictEqual(names(shell(), { types: {}, surface: 'locked' }), [], 'a locked agent loads none of them');
});

test('belay run names the servers and gives one command, and offers no setting for a variable agents never get', async () => {
  const lines = await startLines({ defaults: PASS, dir, env: shell(), home });
  const text = lines.join('\n');
  assert.match(text, /belay settings pass_env ZZ_PAT,ZZ_LOCAL,ZZ_DB_URL,ZZ_PLUG`/);
  assert.match(lines[lines.length - 1], /never get ANTHROPIC_API_KEY, which your MCP server model reads/);
  assert.ok(!text.includes('made-up-value'));
  assert.doesNotMatch(text, /by the setting pass_env/, 'an empty setting says nothing');
});

test('a held-back note does not say that agents can read a variable they never get', () => {
  assert.doesNotMatch(note(['ANTHROPIC_API_KEY'], 'check'), /Every agent/);
  assert.match(note(['ANTHROPIC_API_KEY', 'ZZ_PAT'], 'check'), /Every agent can then read ZZ_PAT\./);
});

test('belay run names every variable pass_env lets through, and which of them agents do not get', async () => {
  const many = ['ZZ_1_KEY', 'ZZ_2_KEY', 'ZZ_3_KEY', 'ZZ_4_KEY', 'ZZ_5_KEY', 'ZZ_6_KEY'];
  const [first] = await startLines({ defaults: null, dir, env: { BELAY_PASS_ENV: [...many, 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].join(',') }, home });
  assert.ok(first.includes(`git hooks have ${many.join(', ')}, OPENAI_API_KEY (not Codex workers); only checks and git hooks have ANTHROPIC_API_KEY.`), first);
});
