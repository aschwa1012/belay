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
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-pass' });
    const check = (args, resumed) => {
      for (const gone of ['--tools', '--setting-sources=', '--strict-mcp-config']) assert.ok(!args.includes(gone), `${gone} is dropped`);
      assert.equal(args[args.indexOf('--disallowedTools') + 1], PA.SUBAGENT_TOOLS.join(','));
      const at = args.indexOf('--mcp-config');
      assert.equal(args.length, at + (resumed ? 4 : 2), 'belay\'s --mcp-config is the last flag (a resume only adds its own)');
    };
    check(argvOf(sb, 'w-pass'), false);
    const settings = JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', 'w-pass', 'settings.json'), 'utf8'));
    assert.ok(!('enabledPlugins' in settings), 'no plugin-disable block');
    assert.ok(settings.attribution, 'the attribution-off block stays without the lever');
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

test('pass: a reviewer and a worker on a review task launch on the user source only, and the global file reaches them once', async () => {
  const sb = sandbox(); const core = createFakeCore();
  const globalFile = `${sb.data}/global-CLAUDE.md`;
  fs.writeFileSync(globalFile, 'GLOBAL-MARK\n');
  require('../../src/run/run-instructions.cjs').fixGlobalInstructions({ dataDir: sb.data, runId: 'run-pass', file: globalFile });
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
    assert.ok(!settingsOf('w-rev').claudeMdExcludes.includes(globalFile), 'the live global file is not excluded: the user source never loads it');
    assert.deepStrictEqual(a._worker('w-rev').surface.setting_sources, ['user']);
    const text = fs.readFileSync(a._worker('w-rev').instructions.path, 'utf8');
    assert.equal(text.split('GLOBAL-MARK').length - 1, 1, 'the frozen copy is appended exactly once');
    assert.equal(row.state, 'running');
    // a pass coder given a review task relaunches on the user source, and back again when the task is no longer one, on the same manager
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-co', agent_type: 'coder' });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), null, 'a coder starts on the default sources');
    assert.ok(settingsOf('w-co').claudeMdExcludes.includes(globalFile), 'and the live global file is excluded');
    core.task.get = async ({ task_id }) => ({ id: task_id, acceptance: { verdict: true } });
    a._worker('w-co').taskId = 't-review';
    await a.restart({ worker_id: 'w-co', first_turn_timeout_ms: 30000 });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), 'user');
    assert.ok(!settingsOf('w-co').claudeMdExcludes.includes(globalFile));
    core.task.get = async ({ task_id }) => ({ id: task_id });
    await a.restart({ worker_id: 'w-co', first_turn_timeout_ms: 30000 });
    assert.equal(sourcesOf(argvOf(sb, 'w-co')), null);
    assert.ok(settingsOf('w-co').claudeMdExcludes.includes(globalFile));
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

test('pass: a worker in a task folder excludes the live project CLAUDE.md the frozen copy replaces; a reviewer does not', async () => {
  const sb = sandbox();
  const proj = `${sb.data}/proj`; fs.mkdirSync(proj);
  fs.writeFileSync(`${proj}/CLAUDE.md`, 'PROJECT-MARK\n');
  require('../../src/run/run-instructions.cjs').fixRunInstructions({ dataDir: sb.data, runId: 'run-pass', projectDir: proj });
  const m = mgr(sb, createFakeCore(), PASS);
  const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'settings.json'), 'utf8'));
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-co2' });
    assert.ok(settingsOf('w-co2').claudeMdExcludes.includes(`${sb.worktree}/CLAUDE.md`), 'the tree\'s own CLAUDE.md is excluded');
    assert.ok(!settingsOf('w-co2').claudeMdExcludes.includes(`${sb.worktree}/CLAUDE.local.md`), 'a file the run did not freeze keeps loading');
    assert.ok(m._worker('w-co2').surface.exclusions.includes('project instructions (frozen copy given)'));
    assert.equal(fs.readFileSync(m._worker('w-co2').instructions.path, 'utf8').split('PROJECT-MARK').length - 1, 1, 'and the frozen copy is still given');
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-rv2', agent_type: 'reviewer' });
    assert.ok(!settingsOf('w-rv2').claudeMdExcludes.includes(`${sb.worktree}/CLAUDE.md`), 'the user source loads no tree file, so nothing is excluded');
  } finally {
    await m.shutdown();
    cleanup(sb.data);
  }
});

test('pass: a frozen CLAUDE.md with an @ import is not excluded; the other file still is', async () => {
  const sb = sandbox(); const proj = `${sb.data}/proj`; fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'PROJECT-MARK\nsee @notes.md\n');
  fs.writeFileSync(path.join(proj, 'CLAUDE.local.md'), 'LOCAL-MARK\n');
  require('../../src/run/run-instructions.cjs').fixRunInstructions({ dataDir: sb.data, runId: 'run-pass', projectDir: proj });
  const m = mgr(sb, createFakeCore(), PASS);
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-imp' });
    const ex = JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', 'w-imp', 'settings.json'), 'utf8')).claudeMdExcludes;
    assert.ok(!ex.includes(`${sb.worktree}/CLAUDE.md`), 'the file with an import keeps loading');
    assert.ok(ex.includes(`${sb.worktree}/CLAUDE.local.md`), 'the other file is still excluded');
  } finally {
    await m.shutdown();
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
