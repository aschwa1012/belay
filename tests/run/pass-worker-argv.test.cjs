'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// pass-worker-argv.test.cjs — worker_surface "pass" for a Claude Code builder worker, driven over the fake executable: the argv of a
// fresh launch and of a resume, and what the start check accepts and refuses in pass mode. The locked launch is pinned by the
// existing surface tests, which this change leaves unchanged.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const L = require('../../src/run/launch.cjs');
const PA = require('../../src/run/pass-argv.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-argv-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: fwd(d), worktree: fwd(path.join(d, 'wt')) };
}

const mgr = (sb, core, agentDefaults, allowCommitAttribution = false) => createRunManager({
  core, dataDir: sb.data, runId: 'run-pass', agentDefaults, allowCommitAttribution,
  paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') },
});
const PASS = { types: {}, path: null, surface: 'pass' };
const argvOf = (sb, id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'argv.json'), 'utf8')).spec.args;

test('pass: a fresh launch and a resume drop the fixed surface, deny the agent tools, and keep belay\'s config last', async () => {
  const sb = sandbox();
  const m = mgr(sb, createFakeCore(), PASS);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-pass', effort: 'high' });
    const check = (args, resumed) => {
      for (const gone of ['--tools', '--setting-sources=', '--strict-mcp-config']) assert.ok(!args.includes(gone), `${gone} is dropped`);
      assert.equal(args[args.indexOf('--disallowedTools') + 1], PA.SUBAGENT_TOOLS.join(','));
      const at = args.indexOf('--mcp-config');
      assert.equal(args.length, at + (resumed ? 4 : 2), 'belay\'s --mcp-config is the last flag (a resume only adds its own)');
    };
    check(argvOf(sb, 'w-pass'), false);
    const settings = JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', 'w-pass', 'settings.json'), 'utf8'));
    assert.ok(!('enabledPlugins' in settings), 'no plugin-disable block');
    assert.ok(settings.hooks && !('disableAllHooks' in settings), 'belay does not switch back on what the user switched off');
    assert.ok(settings.attribution, 'the attribution-off block stays without the lever');
    assert.deepStrictEqual(settings.env, { CLAUDE_CODE_EFFORT_LEVEL: '' }, 'the user\'s variable is cancelled, so --effort decides');
    const m2 = mgr(sb, createFakeCore(), PASS, true); // the lever: main decides the attribution block, pass only drops the plugin block
    try {
      await m2.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-attr' });
      const s2 = JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', 'w-attr', 'settings.json'), 'utf8'));
      assert.ok(!('enabledPlugins' in s2) && !('attribution' in s2), 'pass with the lever: neither block');
    } finally { await m2.shutdown(); }
    await m.restart({ worker_id: 'w-pass' });
    const args = argvOf(sb, 'w-pass');
    assert.ok(args.includes('--resume'));
    check(args, true);
    assert.equal(L.buildEnv({}, { connectorsOff: true }).ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(L.buildEnv({}, {}).ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
  } finally {
    await m.shutdown();
    cleanup(sb.data);
  }
});

test('workers.allow_subagents leaves a pass worker open to other sessions\' messages, not a locked one; a restart by a run without it refuses them', async () => {
  const sb = sandbox(); const core = createFakeCore();
  const inbound = (id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'settings.json'), 'utf8')).crossSessionInbound;
  const a = mgr(sb, core, { ...PASS, allowSubagents: true }); const locked = mgr(sb, createFakeCore(), { types: {}, path: null, surface: 'locked', allowSubagents: true }); const b = mgr(sb, core, PASS);
  try {
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-open' });
    assert.strictEqual(inbound('w-open'), undefined);
    await locked.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-locked' });
    assert.strictEqual(inbound('w-locked'), 'refuse');
    await a.stop({ worker_id: 'w-open', mode: 'kill', timeout_ms: 8000 });
    await b.restart({ worker_id: 'w-open', first_turn_timeout_ms: 30000 }); // another process relaunches it: the file is written again
    assert.strictEqual(inbound('w-open'), 'refuse');
  } finally {
    for (const m of [b, locked, a]) await m.shutdown();
    cleanup(sb.data);
  }
});

test('pass: a reviewer and a worker on a review task launch on the user source only, and a coder is given no pasted file', async () => {
  const sb = sandbox(); const core = createFakeCore();
  const a = mgr(sb, core, PASS); let b = null;
  const sourcesOf = (args) => { const i = args.indexOf('--setting-sources'); return i < 0 ? null : args[i + 1]; };
  const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'settings.json'), 'utf8'));
  try {
    const row = await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-rev', agent_type: 'reviewer' });
    const args = argvOf(sb, 'w-rev');
    assert.equal(sourcesOf(args), 'user');
    assert.ok(!args.includes('--tools') && !args.includes('--strict-mcp-config') && !args.includes('--setting-sources='), 'the rest of the fixed surface is dropped');
    assert.ok(args.includes('--disallowedTools'));
    assert.equal(args.length, args.indexOf('--mcp-config') + 2, 'belay\'s --mcp-config is the last flag');
    assert.deepStrictEqual(a._worker('w-rev').surface.setting_sources, ['user']);
    assert.equal(row.state, 'running');
    // a pass coder given a review task relaunches on the user source, and back again when the task is no longer one, on the same manager
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-co', agent_type: 'coder' });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), null, 'a coder starts on the default sources');
    assert.ok(!('claudeMdExcludes' in settingsOf('w-co')) && !argvOf(sb, 'w-co').includes('--append-system-prompt-file'), 'and Claude Code loads its instruction files');
    core.task.get = async ({ task_id }) => ({ id: task_id, acceptance: { verdict: true } });
    a._worker('w-co').taskId = 't-review';
    await a.restart({ worker_id: 'w-co', first_turn_timeout_ms: 30000 });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), 'user');
    core.task.get = async ({ task_id }) => ({ id: task_id });
    await a.restart({ worker_id: 'w-co', first_turn_timeout_ms: 30000 });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), null);
    // an adopting adapter computes the launch from the row
    await a.stop({ worker_id: 'w-rev', mode: 'kill', timeout_ms: 8000 });
    b = mgr(sb, core, PASS);
    await b.restart({ worker_id: 'w-rev', first_turn_timeout_ms: 30000 });
    assert.equal(sourcesOf(argvOf(sb, 'w-rev')), 'user');
  } finally {
    if (b) await b.shutdown();
    await a.shutdown();
    cleanup(sb.data);
  }
});

test('pass: the start check accepts the user\'s own plugin, server and built-ins, and refuses a denied tool', async () => {
  const sb = sandbox();
  const m = mgr(sb, createFakeCore(), PASS);
  try {
    process.env.FAKE_SURFACE = 'pass-extras';
    const row = await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-extras' });
    assert.equal(row.state, 'running');
    assert.ok(row.surface.plugins.length && row.surface.plugins.every((p) => !('path' in p)), 'plugin names only');
    assert.deepStrictEqual(m._worker('w-extras').surface.denied, PA.SUBAGENT_TOOLS, 'the surface record states the denied list');
    process.env.FAKE_SURFACE = 'denied-tool';
    await assert.rejects(
      () => m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-denied' }),
      (e) => e.code === 'E_NO_READY' && /SendMessage/.test(e.detail.reason),
    );
  } finally {
    delete process.env.FAKE_SURFACE;
    await m.shutdown();
    cleanup(sb.data);
  }
});
