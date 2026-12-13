'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// connectors.test.cjs - the account connectors a pass-mode worker may have (workers.connectors, agents.<type>.connectors, a spawn's
// `connectors`): the launch's deny list, environment and record, a spawn naming an unallowed connector, and the start check. The state file
// Claude Code keeps is a fixture in a temp config folder; the real one is never read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const AD = require('../../src/run/agent-defaults.cjs');
const CN = require('../../src/run/connectors.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');

function sandbox(config) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-connectors-'));
  const cfgDir = path.join(d, 'claude-config'); fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: ['claude.ai Gmail', 'Slack', 'Canva'], oauthAccount: { emailAddress: 'someone-secret@example.invalid' }, projects: { 'C:/p': { history: ['SECRET-PROMPT'] } } }));
  const wt = fwd(path.join(d, 'wt')); fs.mkdirSync(wt, { recursive: true });
  const defaults = AD.fromConfig({ found: true, path: 'c.json', config: { worker_surface: 'pass', ...config } });
  assert.ok(!defaults.error, defaults.error);
  const file = AD.writeFile(fwd(d), defaults); // the orchestrator adapter's agent-defaults file: the run manager in it reads the config from there
  const read = require('../../src/mcp/argv.cjs').parseArgv(['--role', 'orchestrator', '--run', 'run-cn', '--data', fwd(d), '--agent-defaults', file]).agentDefaults;
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: 'run-cn', agentDefaults: read, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  return { d: fwd(d), cfgDir, wt, m, core, defaults: read, settings: (id) => JSON.parse(fs.readFileSync(path.join(d, 'workers', id, 'settings.json'), 'utf8')), envOf: () => JSON.parse(fs.readFileSync(path.join(d, 'env.json'), 'utf8')) };
}

async function withEnv(vars, fn) {
  const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('connectors: a pass worker with an allowlist denies the other known connectors by name and loads connectors; one without is launched off', async () => {
  const sb = sandbox({ workers: { connectors: ['claude.ai Gmail', 'Gmail'], exclude: { mcp_servers: ['my-db'] } }, agents: { tester: { connectors: [] } } });
  const { m } = sb;
  try {
    await withEnv({ CLAUDE_CONFIG_DIR: sb.cfgDir, FAKE_ENV_FILE: path.join(sb.d, 'env.json') }, async () => {
      assert.deepStrictEqual(sb.defaults.connectors, ['Gmail'], 'the config\'s names are the part after "claude.ai "');
      await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-coder', agent_type: 'coder' });
      assert.deepStrictEqual(sb.settings('w-coder').deniedMcpServers, [{ serverName: 'my-db' }, { serverName: 'claude.ai Slack' }, { serverName: 'claude.ai Canva' }], 'the excluded server and every known connector outside the allowlist in the one list, never the allowed one');
      assert.deepStrictEqual(sb.envOf(), { nonblocking: 'false' }, 'the init lists every connector; the off switch is not set');
      const rec = m._worker('w-coder').surface.connectors;
      assert.deepStrictEqual({ allowed: rec.allowed, denied: rec.denied, state: rec.state }, { allowed: ['Gmail'], denied: ['Slack', 'Canva'], state: 'ok' });
      assert.ok(!JSON.stringify(m._worker('w-coder').surface).includes('SECRET') && !JSON.stringify(sb.settings('w-coder')).includes('secret'), 'names only: nothing else of the state file is kept');
      await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-tester', agent_type: 'tester' }); // its own empty list replaces the top level: as before
      assert.deepStrictEqual(sb.settings('w-tester').deniedMcpServers, [{ serverName: 'my-db' }], 'no connector entries: the off switch does that');
      assert.deepStrictEqual(sb.envOf(), { off: 'false' });
    });
  } finally { await m.shutdown(); cleanup(sb.d); }
});

test('connectors: a spawn may narrow the allowlist and is refused, with nothing written, when it names another connector', async () => {
  const sb = sandbox({ workers: { connectors: ['Gmail', 'Slack'] } });
  const { m } = sb;
  try {
    await withEnv({ CLAUDE_CONFIG_DIR: sb.cfgDir }, async () => {
      await assert.rejects(() => m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-no', agent_type: 'coder', connectors: ['Canva'] }), (e) => e.code === 'E_CONNECTOR_NOT_ALLOWED' && /Canva/.test(e.message) && /Gmail, Slack/.test(e.message));
      assert.ok(!fs.existsSync(path.join(sb.d, 'workers', 'w-no')), 'no folder, no row');
      await assert.rejects(() => m.spawn({ substrate: 'codex', worktree: sb.wt, prompt: 'hi', worker_id: 'w-cx', connectors: ['Gmail'] }), (e) => e.code === 'E_CONNECTOR_NOT_ALLOWED');
      await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-narrow', agent_type: 'coder', connectors: ['Gmail'] });
      assert.deepStrictEqual(sb.settings('w-narrow').deniedMcpServers.map((s) => s.serverName), ['claude.ai Slack', 'claude.ai Canva'], 'the narrowed-away Slack is denied too');
      assert.deepStrictEqual(require('../../src/run/deny-tools.cjs').rowTools(m._worker('w-narrow'), []).connectors, ['Gmail'], 'the narrowing rides the row\'s tools object');
    });
    CN.resetSeen();
    await withEnv({ CLAUDE_CONFIG_DIR: path.join(sb.d, 'no-such-folder'), FAKE_SURFACE: 'connectors', FAKE_CONNECTORS: 'Gmail:connected,Canva:needs-auth' }, async () => { // a connector that needs a human to sign in is not refused
      await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-quiet', agent_type: 'coder' });
      const q = m._worker('w-quiet');
      assert.deepStrictEqual({ launches: q.launches, quiet: q.surface.connectors.present_not_connected, retried: q.surface.connectors.retried }, { launches: 1, quiet: ['Canva'], retried: false }, 'one start, and the connector is in the record');
      await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-quiet2', agent_type: 'coder' });
      assert.deepStrictEqual(sb.settings('w-quiet2').deniedMcpServers, [{ serverName: 'claude.ai Canva' }], 'learned: the next launch of the process denies it');
    });
  } finally { await m.shutdown(); cleanup(sb.d); }
});

test('connectors: a start refused only for a connector outside the set is made once more with it denied; a second refusal stands', async () => {
  const sb = sandbox({ workers: { connectors: ['Gmail'] } });
  const { m, core } = sb;
  CN.resetSeen();
  const states = (id) => core.rowsFor(id).map((r) => r.state);
  try {
    await withEnv({ CLAUDE_CONFIG_DIR: path.join(sb.d, 'no-such-folder'), FAKE_SURFACE: 'connectors' }, async () => { // the state file is missing: the init is the first to show Slack
      const row = await m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-retry', agent_type: 'coder' });
      assert.equal(row.state, 'running');
      const w = m._worker('w-retry');
      assert.equal(w.launches, 2, 'exactly two starts');
      assert.ok(!states('w-retry').includes('dead'), 'the first process is not a death: no dead row, so no wake');
      assert.deepStrictEqual(sb.settings('w-retry').deniedMcpServers, [{ serverName: 'claude.ai Slack' }], 'the learned name is denied on the second start');
      assert.deepStrictEqual({ retried: w.surface.connectors.retried, denied: w.surface.connectors.denied }, { retried: true, denied: ['Slack'] }, 'the record of the start that stands says so');
    });
    CN.resetSeen();
    await withEnv({ CLAUDE_CONFIG_DIR: path.join(sb.d, 'no-such-folder'), FAKE_SURFACE: 'connectors-stubborn' }, async () => { // a session that lists it whatever is denied
      await assert.rejects(() => m.spawn({ substrate: 'claude-code', worktree: sb.wt, prompt: 'hi', worker_id: 'w-stub', agent_type: 'coder' }), (e) => e.code === 'E_NO_READY' && /claude\.ai Slack/.test(e.message) && /one retry/.test(e.message) && !/next launch/.test(e.message));
      assert.equal(m._worker('w-stub').launches, 2, 'never a third start');
      assert.deepStrictEqual(states('w-stub').filter((s) => s === 'dead'), ['dead'], 'one dead row, written for the refusal that stands');
    });
  } finally { await m.shutdown(); cleanup(sb.d); }
});
test('connectors: the headless orchestrator is not refused for a connector that needs sign-in, is refused for a connected one, and an exclusion denies it', async () => {
  const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
  const run = async (connectors, exclude) => {
    const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-conn-orch-')));
    fs.mkdirSync(`${d}/wt`, { recursive: true }); fs.mkdirSync(`${d}/.belay`, { recursive: true });
    const core = createFakeCore(); core.worker = { ...core.worker, list: async () => ({ workers: [] }) };
    const agentDefaults = { types: { orchestrator: { worker_surface: 'pass', connectors: ['Gmail'], ...(exclude ? { exclude: { tools: [], mcp_servers: exclude, plugins: [], instructions: [] } } : {}) } }, path: null, surface: null };
    try {
      return await withEnv({ BELAY_CLAUDE_EXE: FAKE, FAKE_SURFACE: 'connectors', FAKE_CONNECTORS: connectors, CLAUDE_CONFIG_DIR: `${d}/none` }, () => runOrchestrator({
        core, runId: 'run-conn-orch', dataDir: `${d}/.belay`,
        spec: { worktree: `${d}/wt`, promptText: 'hello', orchestratorDir: `${d}/orch`, model: 'claude-sonnet-5', allowedTools: null, startupTimeoutMs: 8000, timeoutMs: 0, mcpToolTimeoutMs: 60000, pollMs: 100, closeGraceMs: 3000, agentDefaults },
        onAttached: async () => ({ ok: true }),
      }));
    } finally { cleanup(d); }
  };
  CN.resetSeen();
  const quiet = await run('Gmail:connected,Slack:needs-auth');
  assert.doesNotMatch(String(quiet.ended_by), /connector/, quiet.ended_by);
  assert.deepStrictEqual(quiet.orchestrator.surface_record.connectors.present_not_connected, ['Slack'], 'recorded, not refused');
  CN.resetSeen();
  const loud = await run('Gmail:connected,Canva:connected');
  assert.match(String(loud.ended_by), /claude\.ai Canva/);
  assert.match(String(loud.ended_by), /exclude\.mcp_servers/, 'the refusal says what to do');
  CN.resetSeen();
  const excluded = await run('Gmail:connected,Canva:connected', ['claude.ai Canva']); // what the message says holds: the name is denied, the init no longer lists it
  assert.doesNotMatch(String(excluded.ended_by), /connector/, excluded.ended_by);
});