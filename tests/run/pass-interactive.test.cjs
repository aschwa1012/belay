'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// pass-interactive.test.cjs - worker_surface "pass" for the interactive orchestrator: its argv and settings file, and its surface gate,
// which records what the session had instead of ending it. No real session: the fixtures are cut from a Claude Code 2.1.321 session
// (debug log and session file) with every user path, name and id replaced.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const L = require('../../src/run/launch.cjs');
const PO = require('../../src/run/pass-orchestrator.cjs');
const S = require('../../src/run/interactive-surface.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => String(p).replace(/\\/g, '/');
const FIX = path.join(__dirname, 'fixtures', 'interactive');
const DEBUG = fs.readFileSync(path.join(FIX, 'debug-pass-record.log'), 'utf8');
const SESSION = fs.readFileSync(path.join(FIX, 'session-pass-record.jsonl'), 'utf8');
const SID = '00000000-0000-0000-0000-000000000000';
const SPAWN = Date.parse('2026-12-10T00:00:00Z');
const REQ = { model: 'claude-sonnet-5-5', permissionMode: 'auto', effort: 'medium' };
const EXPECT = ['mcp__belay__git_read', 'mcp__belay__integrate', 'mcp__belay__worker_spawn'];

test('pass: the interactive argv drops the fixed surface, keeps belay\'s config the last MCP flag, and the settings file has no plugin-disable block', async () => {
  const base = { mcpJsonPath: '/o/mcp.json', settingsPath: '/o/settings.json', appendSystemPromptFile: '/o/p.md', sessionId: SID, debugFile: '/o/d.log', pluginDir: '/o/plugin' };
  const argv = L.orchestratorInteractiveArgv({ ...base, pass: true, disallowed: ['NotebookEdit'] });
  for (const gone of ['--tools', '--setting-sources=', '--strict-mcp-config']) assert.ok(!argv.includes(gone), `${gone} is dropped`);
  assert.strictEqual(argv[argv.indexOf('--disallowedTools') + 1], 'NotebookEdit', 'the user\'s exclusions only');
  assert.ok(argv.indexOf('--mcp-config') > argv.indexOf('--plugin-dir'), 'belay\'s config comes after the plugin dir');
  assert.deepStrictEqual(argv.slice(argv.indexOf('--mcp-config') + 2), ['--session-id', SID, '--debug-file', '/o/d.log'], 'only the session id and the debug file follow');
  assert.ok(L.orchestratorInteractiveArgv(base).includes('--strict-mcp-config'), 'locked is as before');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-inter-'));
  try {
    const r = L.writeOrchestratorFiles({ dir: `${fwd(d)}/orch`, runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, pass: { denied: [], excludes: [] } });
    assert.ok(!('enabledPlugins' in JSON.parse(fs.readFileSync(r.settingsPath, 'utf8'))), 'the built-in claude-platform plugin loads: nothing disables it');
    const defaults = require('../../src/run/agent-defaults.cjs').fromConfig({ found: true, path: 'c.json', config: { agents: { orchestrator: { worker_surface: 'pass', exclude: { mcp_servers: ['my-db'], tools: ['NotebookEdit'] } } } } });
    const opts = PO.options({ mode: PO.modeFor(defaults), dataDir: `${fwd(d)}/.belay`, runId: 'r', defaults });
    const x = L.writeOrchestratorFiles({ dir: `${fwd(d)}/orch2`, runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, pass: opts });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(x.settingsPath, 'utf8')).deniedMcpServers, [{ serverName: 'my-db' }], 'an excluded server is denied in the interactive orchestrator\'s settings file too');
    assert.deepStrictEqual(opts.denied, ['NotebookEdit']);
    // Through the real launcher (it stops after writing its files): agents.orchestrator.connectors does not deny a connector in the user's own
    // interactive session, whatever the state file knows; the user's excluded server is the only entry.
    fs.mkdirSync(`${fwd(d)}/cfg`); fs.writeFileSync(`${fwd(d)}/cfg/.claude.json`, JSON.stringify({ claudeAiMcpEverConnected: ['Gmail', 'Slack', 'Canva'] }));
    const withConn = require('../../src/run/agent-defaults.cjs').fromConfig({ found: true, path: 'c.json', config: { agents: { orchestrator: { worker_surface: 'pass', connectors: ['Gmail'], exclude: { mcp_servers: ['my-db'] } } } } });
    fs.mkdirSync(`${fwd(d)}/wt`); fs.mkdirSync(`${fwd(d)}/.belay`, { recursive: true });
    fs.writeFileSync(`${fwd(d)}/wt/CLAUDE.md`, 'PROJECT-MARK\n'); require('../../src/run/run-instructions.cjs').fixRunInstructions({ dataDir: `${fwd(d)}/.belay`, runId: 'run-pi', projectDir: `${fwd(d)}/wt` });
    const core = require('./fake-core.cjs').createFakeCore(); core.worker = { ...core.worker, list: async () => ({ workers: [] }) };
    const stop = new Error('stopped after the files, before any spawn');
    const savedCfg = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = `${fwd(d)}/cfg`;
    try {
      await assert.rejects(require('../../src/run/orchestrator-interactive.cjs').runInteractiveOrchestrator({
        core, runId: 'run-pi', dataDir: `${fwd(d)}/.belay`, onAttached: async () => ({ ok: true }), deps: { argv: () => { throw stop; } },
        spec: { worktree: `${fwd(d)}/wt`, promptText: 'hello', orchestratorDir: `${fwd(d)}/orch3`, model: 'claude-sonnet-5', allowedTools: null, startupTimeoutMs: 8000, timeoutMs: 0, mcpToolTimeoutMs: 60000, pollMs: 100, closeGraceMs: 3000, interactiveSurfaceMs: 1000, agentDefaults: withConn },
      }), (e) => e === stop);
      const s3 = JSON.parse(fs.readFileSync(`${fwd(d)}/orch3/settings.json`, 'utf8'));
      assert.deepStrictEqual(s3.deniedMcpServers, [{ serverName: 'my-db' }], 'only the excluded server: no connector is denied in the interactive session');
      assert.ok(s3.claudeMdExcludes.includes(`${fwd(d)}/wt/CLAUDE.md`), 'the live project file is excluded: belay\'s frozen copy is the one the session gets');
    } finally { if (savedCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedCfg; }
  } finally { cleanup(d); }
  assert.ok(!('ENABLE_CLAUDEAI_MCP_SERVERS' in L.buildEnv({}, { substrate: 'claude-code', interactive: true, orchestrator: true })), 'the launcher asks for no connectors-off variable');
});

// The gate over real temp files, as the launcher runs it: debug log and session file written, the gate polling them.
async function gate(debugText, sessionText, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-inter-'));
  const proj = path.join(dir, 'projects', S.encodeCwd('C:\\w'));
  fs.mkdirSync(proj, { recursive: true });
  const dfile = path.join(dir, 'd.log');
  fs.writeFileSync(dfile, debugText);
  fs.writeFileSync(path.join(proj, `${SID}.jsonl`), sessionText);
  const g = S.createInteractiveGate({
    debugFile: dfile, projectsDir: path.join(dir, 'projects'), cwd: 'C:\\w', sessionId: SID, spawnedAt: SPAWN, surfaceMs: 150, settleMs: 150, pollMs: 20,
    requested: { ...REQ, record: true, recordLaunch: { settingSources: ['default'], denied: [], exclusions: [], userSettingsFile: null, expectBelay: EXPECT }, ...over },
  });
  try {
    const debug = await g.debug; const session = await g.session;
    return { debug, session, record: g.surfaceRecord() };
  } finally { g.stop(); cleanup(dir); }
}

test('pass: the recording gate settles ok over a pass session and states what it had, with no path', async () => {
  const r = await gate(DEBUG, SESSION);
  assert.strictEqual(r.debug.ok, true, JSON.stringify(r.debug.checks.filter((c) => c.ok !== true)));
  assert.strictEqual(r.session.ok, true, JSON.stringify(r.session.checks.filter((c) => c.ok !== true)));
  const rec = r.record;
  assert.strictEqual(rec.skills.n, 15);
  assert.strictEqual(rec.instruction_files, 1, 'a count');
  assert.deepStrictEqual(rec.plugins.names, ['belay', 'codex', 'engineering']);
  assert.deepStrictEqual(rec.servers.list.map((s) => `${s.name}=${s.status}`).sort(), ['asana=left out', 'belay=connected', 'claude-artifacts=failed', 'plugin:engineering:gmail=not configured']);
  assert.strictEqual(rec.first_call_tokens, 55093);
  assert.strictEqual(rec.messaging_socket, true);
  assert.deepStrictEqual(rec.belay_tools, { expected: 3, present: 2, missing: ['mcp__belay__worker_spawn'], unexpected: [] }, 'compared and recorded, never a kill');
  assert.ok(!JSON.stringify(rec).includes('sandbox'), 'no path');
  const locked = S.checkDebugLog(DEBUG, { ...REQ, record: false });
  assert.strictEqual(locked.ok, false, 'the same log still fails the locked check');
});

test('pass: MEMORY.md (a file of type AutoMem) is recorded as memory on, not counted as an instruction file; locked still fails on it', async () => {
  // The real session shape (a Claude Code 2.1.293 session, scrubbed): five files, the last of type AutoMem. Not measured on the current version.
  const withMemory = fs.readFileSync(path.join(FIX, 'session-leak-instructions.jsonl'), 'utf8') + SESSION;
  const r = await gate(DEBUG, withMemory);
  assert.strictEqual(r.session.ok, true, JSON.stringify(r.session.checks.filter((c) => c.ok !== true)));
  assert.strictEqual(r.record.memory_paths, true);
  assert.strictEqual(r.record.instruction_files, 5, 'the four CLAUDE.md files and the one of the plain session, without MEMORY.md');
  assert.ok(!JSON.stringify(r.record).includes('MEMORY.md'), 'no path');
  assert.match(S.checkSessionFile(withMemory, { ...REQ, record: false }).checks.find((c) => c.name === 'no_instructions').detail, /AutoMem:/);
  const dbg = S.checkDebugLog(fs.readFileSync(path.join(FIX, 'debug-leak.log'), 'utf8'), { ...REQ, record: true }); // the debug half: the [AutoMem] line is not an instruction file either
  assert.strictEqual(dbg.facts.instruction_files, 4);
  assert.strictEqual(dbg.facts.auto_memory, true);
});

test('pass: the user\'s own directory plugins load beside belay\'s: a recorded count in pass mode, still a failure when locked', () => {
  const log = fs.readFileSync(path.join(FIX, 'debug-pass-dirplugins.log'), 'utf8'); // the count goes 1 then 3, as in a real session
  const req = { ...REQ, plugin: { name: 'belay', dir: 'C:/sandbox/orch/plugin' } };
  const rec = S.checkDebugLog(log, { ...req, record: true });
  assert.strictEqual(rec.ok, true, JSON.stringify(rec.checks.filter((c) => c.ok !== true)));
  assert.strictEqual(rec.facts.other_directory_plugins, 2);
  assert.strictEqual(require('../../src/run/interactive-record.cjs').build({ debugText: log, sessionText: '', launch: { settingSources: ['default'], denied: [], exclusions: [] } }).other_directory_plugins, 2);
  assert.match(S.checkDebugLog(log, req).checks.find((c) => c.name === 'belay_plugin').detail, /Loaded 3 directory-loaded plugins; expected 1/);
});

test('pass: a Claude Code below the version floor still fails in record mode', async () => {
  const below = (t) => t.replace(/cc_version=\d+\.\d+\.\d+/g, 'cc_version=2.1.279').replace(/"version":"2\.1\.321"/g, '"version":"2.1.279"');
  const r = await gate(below(DEBUG), below(SESSION));
  assert.strictEqual(r.debug.ok, false);
  assert.strictEqual(r.debug.failed, 'version');
  assert.strictEqual(r.session.failed, 'version');
});
