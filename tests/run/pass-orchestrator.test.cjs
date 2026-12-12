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
const ORCH_PASS = { types: { orchestrator: { worker_surface: 'pass' } }, path: null, surface: null };

test('pass: the orchestrator drops the fixed surface, keeps belay\'s config last, and the interactive one is told it stays locked', () => {
  const argv = L.orchestratorLaunchArgv({ mcpJsonPath: '/o/mcp.json', settingsPath: '/o/settings.json', pass: true, resumeSessionId: 's-1' });
  for (const gone of ['--tools', '--setting-sources=', '--strict-mcp-config', '--disallowedTools']) assert.ok(!argv.includes(gone), `${gone} is dropped`);
  assert.equal(argv.indexOf('--mcp-config'), argv.indexOf('--resume') - 2, 'belay\'s --mcp-config is the last flag before the resume');
  assert.ok(L.orchestratorLaunchArgv({ mcpJsonPath: '/o/mcp.json', settingsPath: '/o/settings.json' }).includes('--strict-mcp-config'), 'locked is as before');
  assert.equal(PO.modeFor({ types: {}, surface: 'pass' }), 'pass', 'the top-level value applies when the orchestrator has none');
  assert.equal(PO.modeFor({ types: { orchestrator: { worker_surface: 'locked' } }, surface: 'pass' }), 'locked');
  assert.match(PO.interactiveNote(ORCH_PASS), /still launches locked/);
  assert.equal(L.buildEnv({}, { connectorsOff: true, orchestrator: true }).ENABLE_CLAUDEAI_MCP_SERVERS, 'false', 'connectors are off in the orchestrator\'s environment');
  assert.equal(PO.interactiveNote(null), null);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-orch-'));
  try {
    const r = L.writeOrchestratorFiles({ dir: `${fwd(d)}/orch`, runId: 'r', dataDir: `${fwd(d)}/.belay`, mcpPath: 'x.cjs', settingsPath: null, pass: { denied: [], excludes: [] } });
    assert.ok(!('enabledPlugins' in JSON.parse(fs.readFileSync(r.settingsPath, 'utf8'))), 'no plugin-disable block');
  } finally { cleanup(d); }
});

async function orchestrate(knob) {
  const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-orch-')));
  const dataDir = `${d}/.belay`;
  fs.mkdirSync(`${d}/wt`, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  const core = createFakeCore();
  core.worker = { ...core.worker, list: async () => ({ workers: [] }) };
  const saved = process.env.BELAY_CLAUDE_EXE;
  process.env.BELAY_CLAUDE_EXE = FAKE; process.env.FAKE_SURFACE = knob;
  try {
    const result = await runOrchestrator({
      core, runId: 'run-pass-orch', dataDir,
      spec: { worktree: `${d}/wt`, promptText: 'hello', orchestratorDir: `${d}/orch`, model: 'claude-sonnet-5', allowedTools: null, startupTimeoutMs: 8000, timeoutMs: 0, mcpToolTimeoutMs: 60000, pollMs: 100, closeGraceMs: 3000, agentDefaults: ORCH_PASS },
      onAttached: async () => ({ ok: true }),
    });
    return { result, argv: JSON.parse(fs.readFileSync(`${d}/orch/argv.json`, 'utf8')).spec.args };
  } finally {
    if (saved === undefined) delete process.env.BELAY_CLAUDE_EXE; else process.env.BELAY_CLAUDE_EXE = saved;
    delete process.env.FAKE_SURFACE;
    cleanup(d);
  }
}

test('pass: the start check accepts the user\'s server and the agent tools, records the session, and refuses belay tools that are not the adapter\'s own', async () => {
  const { result, argv } = await orchestrate('pass-subagents');
  assert.doesNotMatch(String(result.ended_by), /surface|belay denied|adapter/, `the pass init is accepted: ${result.ended_by}`);
  const rec = result.orchestrator.surface_record;
  assert.ok(rec.tools.builtin.includes('Agent') && rec.servers.list.some((s) => s.name === 'user_srv'), JSON.stringify(rec));
  assert.deepStrictEqual(rec.setting_sources, ['default']);
  assert.ok(!argv.includes('--tools') && !argv.includes('--strict-mcp-config'), 'the argv the fake received is the pass one');
  const shadow = await orchestrate('foreign-belay'); // a second server named belay replaced the adapter
  assert.match(String(shadow.result.ended_by), /not the adapter's own listing/, shadow.result.ended_by);
});
