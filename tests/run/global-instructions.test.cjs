'use strict';
require('../helpers/tmp.cjs');
// global-instructions.test.cjs — the user's global instruction file is frozen at run start and appended after the project's text for
// an agent whose worker_surface is pass, and for nobody else. The fake executable; no Claude Code.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RI = require('../../src/run/run-instructions.cjs');
const WS = require('../../src/run/worker-surface.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');

async function spawnText(d, agentDefaults, id, agent_type = null) {
  const m = createRunManager({ core: createFakeCore(), dataDir: fwd(path.join(d, 'run')), runId: 'run-g', agentDefaults, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  try {
    const out = await m.spawn({ substrate: 'claude-code', worktree: fwd(path.join(d, 'tree')), prompt: 'go', worker_id: id, agent_type });
    const args = JSON.parse(fs.readFileSync(path.join(d, 'run', 'workers', id, 'argv.json'), 'utf8')).spec.args;
    const i = args.indexOf('--append-system-prompt-file');
    return { out, text: i === -1 ? null : fs.readFileSync(args[i + 1], 'utf8') };
  } finally { await m.shutdown().catch(() => {}); }
}

test('global instructions: frozen at run start, appended after the project text for pass only, and named by status', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-global-'));
  try {
    const main = path.join(d, 'main'); const tree = path.join(d, 'tree'); const data = fwd(path.join(d, 'run'));
    fs.mkdirSync(main); fs.mkdirSync(tree);
    fs.writeFileSync(path.join(main, 'CLAUDE.md'), 'project rules\n');
    const file = fwd(path.join(d, 'home', 'CLAUDE.md'));
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'my global rules\n');
    RI.fixRunInstructions({ dataDir: data, runId: 'run-g', projectDir: fwd(main) });
    assert.equal(RI.fixGlobalInstructions({ dataDir: data, runId: 'run-g', file }).ok, true);
    fs.writeFileSync(file, 'edited after the freeze\n'); // a later edit reaches nobody

    const locked = await spawnText(d, { types: {}, path: null, surface: null }, 'w-locked');
    assert.equal(locked.text, 'project rules\n', 'locked, the default: the project text only');
    const pass = await spawnText(d, { types: {}, path: null, surface: 'pass' }, 'w-pass');
    assert.equal(pass.text, 'project rules\n\n\nmy global rules\n');
    assert.equal(pass.out.instructions.global.path, file);
    const own = await spawnText(d, { types: { coder: { worker_surface: 'locked' } }, path: null, surface: 'pass' }, 'w-own', 'coder');
    assert.equal(own.text, 'project rules\n', 'a type override beats the top-level value');

    RI.fixRunInstructions({ dataDir: data, runId: 'run-p', projectDir: fwd(main), orchestratorPass: true });
    assert.match(RI.statusLine(RI.summary(data, 'run-p')), /the orchestrator loads its own files/);
    assert.doesNotMatch(RI.statusLine(RI.summary(data, 'run-g')), /orchestrator/, 'a locked run is told nothing of the other case');
    assert.match(RI.statusLine(RI.summary(data, 'run-g')), new RegExp(`the global file ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});

test('global instructions: the surface reaches the adapter through agent-defaults.json (top level alone, with a type key, a type override)', () => {
  const AD = require('../../src/run/agent-defaults.cjs');
  const { parseArgv } = require('../../src/mcp/argv.cjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-global-'));
  try {
    const hop = (config) => {
      const mine = AD.fromConfig({ found: true, path: 'cfg', config });
      const file = AD.writeFile(d, mine);
      return file ? parseArgv(['--role', 'orchestrator', '--run', 'run-g', '--data', `${d}/store`, '--agent-defaults', file]).agentDefaults : null;
    };
    const top = hop({ worker_surface: 'pass' });
    assert.equal(WS.forType(top, 'coder'), 'pass', 'top level alone writes the file and the adapter reads it');
    const both = hop({ worker_surface: 'pass', agents: { coder: { model: 'claude-sonnet-5-5', worker_surface: 'locked' } } });
    assert.equal(WS.forType(both, 'coder'), 'locked');
    assert.equal(WS.forType(both, 'tester'), 'pass');
    assert.equal(hop({}), null, 'a default config writes no file');
    assert.equal(WS.anyPass(AD.fromConfig({ found: true, path: 'cfg', config: { agents: { coder: { worker_surface: 'locked' } } } })), false);
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});

test('global instructions: a missing file is recorded and the exclusion helper names the live path only for default sources', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-global-'));
  try {
    const data = fwd(path.join(d, 'run')); const file = fwd(path.join(d, 'none', 'CLAUDE.md'));
    assert.equal(RI.fixGlobalInstructions({ dataDir: data, runId: 'r', file }).ok, true);
    assert.match(JSON.parse(fs.readFileSync(path.join(d, 'run', 'instructions-r-global.json'), 'utf8')).reason, /no global instruction file/);
    assert.equal(WS.globalFile({ home: 'D:\\home\\x', env: {} }), 'D:/home/x/.claude/CLAUDE.md');
    assert.equal(WS.globalFile({ home: 'D:/h', env: { CLAUDE_CONFIG_DIR: 'D:/cfg' } }), 'D:/cfg/CLAUDE.md');
    assert.deepEqual(WS.globalExcludes({ settingSources: null, file }), [file], 'default sources load the live file');
    assert.deepEqual(WS.globalExcludes({ settingSources: 'user', file }), [], 'user alone does not');
    assert.equal(WS.forType({ types: { reviewer: { worker_surface: 'pass' } }, surface: null }, 'reviewer'), 'pass');
    assert.equal(WS.forType(null, 'coder'), 'locked');
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});
