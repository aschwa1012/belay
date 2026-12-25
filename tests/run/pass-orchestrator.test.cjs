'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// pass-orchestrator.test.cjs - worker_surface "pass" for the headless orchestrator: its argv and settings file, and the start check over
// the fake executable. The locked launch is pinned by the existing orchestrator and surface tests, which this change leaves unchanged.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const L = require('../../src/run/launch.cjs');
const PO = require('../../src/run/pass-orchestrator.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');
const EXCLUDE = { tools: [], mcp_servers: [], plugins: [], instructions: ['~/x/NOTES.md', '**/rules/a.md'] };
const ORCH_PASS = { types: { orchestrator: { worker_surface: 'pass', exclude: EXCLUDE } }, path: null, surface: null };

test('pass: the orchestrator drops the fixed surface, keeps belay\'s config last', () => {
  const argv = L.orchestratorLaunchArgv({ mcpJsonPath: '/o/mcp.json', settingsPath: '/o/settings.json', pass: true, resumeSessionId: 's-1' });
  for (const gone of ['--tools', '--setting-sources=', '--strict-mcp-config', '--disallowedTools']) assert.ok(!argv.includes(gone), `${gone} is dropped`);
  assert.equal(argv.indexOf('--mcp-config'), argv.indexOf('--resume') - 2, 'belay\'s --mcp-config is the last flag before the resume');
  assert.ok(L.orchestratorLaunchArgv({ mcpJsonPath: '/o/mcp.json', settingsPath: '/o/settings.json' }).includes('--strict-mcp-config'), 'locked is as before');
  assert.equal(PO.modeFor({ types: {}, surface: 'pass' }), 'pass', 'the top-level value applies when the orchestrator has none');
  assert.equal(PO.modeFor({ types: { orchestrator: { worker_surface: 'locked' } }, surface: 'pass' }), 'locked');
  assert.equal(L.buildEnv({}, { connectorsOff: true, orchestrator: true }).ENABLE_CLAUDEAI_MCP_SERVERS, 'false', 'connectors are off in the orchestrator\'s environment');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-orch-'));
  try {
    const r = L.writeOrchestratorFiles({ dir: `${fwd(d)}/orch`, runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, cwd: `${fwd(d)}/wt`, pass: { denied: [], excludes: [] } });
    const s = JSON.parse(fs.readFileSync(r.settingsPath, 'utf8'));
    assert.ok(!('enabledPlugins' in s), 'no plugin-disable block');
    assert.ok(!('autoMemoryEnabled' in s) && !('autoDreamEnabled' in s) && !('autoMemoryDirectory' in s), 'a pass orchestrator leaves auto memory to Claude Code and the user');
    const locked = JSON.parse(fs.readFileSync(L.writeOrchestratorFiles({ dir: `${fwd(d)}/orch-locked`, runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, cwd: `${fwd(d)}/wt` }).settingsPath, 'utf8'));
    assert.strictEqual(locked.autoMemoryEnabled, false); assert.strictEqual(locked.autoDreamEnabled, false);
    const w = L.writeWorkerFiles({ dir: `${fwd(d)}/w`, workerId: 'w1', runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, cwd: `${fwd(d)}/wt`, pass: { denied: [], excludes: [] } });
    const ws = JSON.parse(fs.readFileSync(w.settingsPath, 'utf8'));
    assert.strictEqual(ws.autoMemoryEnabled, false, 'a pass-mode worker never has auto memory'); assert.strictEqual(ws.autoDreamEnabled, false);
  } finally { cleanup(d); }
});

test('no orchestrator refuses other sessions\' messages: headless and interactive, pass and locked', () => {
  const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-orch-inbound-')));
  try {
    for (const interactive of [false, true]) for (const mode of ['pass', 'locked']) {
      const pass = PO.options({ mode, defaults: ORCH_PASS, interactive });
      const r = L.writeOrchestratorFiles({ dir: `${d}/${mode}-${interactive}`, runId: 'r', dataDir: `${d}/.belay`, mcpPath: 'x.cjs', settingsPath: null, cwd: `${d}/wt`, killGuard: !interactive, pass });
      assert.ok(!('crossSessionInbound' in JSON.parse(fs.readFileSync(r.settingsPath, 'utf8'))), `${mode}, interactive: ${interactive}`);
    }
  } finally { cleanup(d); }
});

async function orchestrate(knob) {
  const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-orch-')));
  const dataDir = `${d}/.belay`;
  fs.mkdirSync(`${d}/wt`, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(`${d}/wt/CLAUDE.md`, 'project rules'); fs.writeFileSync(`${d}/global.md`, 'global rules');
  const RI = require('../../src/run/run-instructions.cjs'); // frozen, as `belay run` does for its workers
  RI.fixRunInstructions({ dataDir, runId: 'run-pass-orch', projectDir: `${d}/wt` });  const core = createFakeCore();
  core.worker = { ...core.worker, list: async () => ({ workers: [] }) };
  const saved = process.env.BELAY_CLAUDE_EXE;
  process.env.BELAY_CLAUDE_EXE = FAKE; process.env.FAKE_SURFACE = knob;
  try {
    const result = await runOrchestrator({
      core, runId: 'run-pass-orch', dataDir,
      spec: { worktree: `${d}/wt`, promptText: 'hello', orchestratorDir: `${d}/orch`, model: 'claude-sonnet-5', allowedTools: null, startupTimeoutMs: 8000, timeoutMs: 0, mcpToolTimeoutMs: 60000, pollMs: 100, closeGraceMs: 3000, agentDefaults: ORCH_PASS, effort: 'high' },
      onAttached: async () => ({ ok: true }),
    });
    return { result, argv: JSON.parse(fs.readFileSync(`${d}/orch/argv.json`, 'utf8')).spec.args, settings: JSON.parse(fs.readFileSync(`${d}/orch/settings.json`, 'utf8')) };
  } finally {
    if (saved === undefined) delete process.env.BELAY_CLAUDE_EXE; else process.env.BELAY_CLAUDE_EXE = saved;
    delete process.env.FAKE_SURFACE;
    cleanup(d);
  }
}

test('pass: a session that reports a memory folder is accepted and recorded as a flag, never the path; a locked gate refuses it', async () => {
  const { result } = await orchestrate('memory');
  assert.doesNotMatch(String(result.ended_by), /memory/, `the pass init is accepted: ${result.ended_by}`);
  const rec = result.orchestrator.surface_record;
  assert.strictEqual(rec.memory_paths, true);
  assert.ok(!JSON.stringify(rec).includes('fake/memory'), 'no path');
  const ready = { tools: ['mcp__belay__x'], plugins: [], memory_paths: { auto: 'C:/fake/memory/' } };
  assert.match(require('../../src/run/surface.cjs').checkSurface(ready, { tools: [] }).reason, /memory_paths/);
});

test('pass: the start check accepts the user\'s server and the agent tools, records the session, and refuses belay tools that are not the adapter\'s own', async () => {
  const { result, argv, settings } = await orchestrate('pass-subagents');
  assert.deepStrictEqual(settings.env, { CLAUDE_CODE_EFFORT_LEVEL: '' }, 'the user\'s variable is cancelled, so --effort decides');
  assert.doesNotMatch(String(result.ended_by), /surface|belay denied|adapter/, `the pass init is accepted: ${result.ended_by}`);
  const rec = result.orchestrator.surface_record;
  assert.ok(rec.tools.builtin.includes('Agent') && rec.servers.list.some((s) => s.name === 'user_srv'), JSON.stringify(rec));
  assert.deepStrictEqual(rec.setting_sources, ['default']);
  assert.ok(!argv.includes('--tools') && !argv.includes('--strict-mcp-config'), 'the argv the fake received is the pass one');
  assert.ok(!argv.includes('--append-system-prompt-file'), 'no copy of the frozen files: Claude Code loads the live ones');
  assert.deepStrictEqual(settings.claudeMdExcludes, [`${fwd(os.homedir())}/x/NOTES.md`, '**/rules/a.md'], 'only the user\'s own exclusions, `~` expanded');
  const shadow = await orchestrate('foreign-belay'); // a second server named belay replaced the adapter
  assert.match(String(shadow.result.ended_by), /not the adapter's own listing/, shadow.result.ended_by);
});
