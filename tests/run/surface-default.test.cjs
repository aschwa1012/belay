'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// surface-default.test.cjs - the worker_surface default. With no setting a Claude Code worker, the headless orchestrator and the
// interactive orchestrator (both read PO.modeFor) resolve to pass; `locked` restores the fixed launch; a stage job is locked either way,
// and takes belay's copy of the project's instructions.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PA = require('../../src/run/pass-argv.cjs');
const PO = require('../../src/run/pass-orchestrator.cjs');
const RI = require('../../src/run/run-instructions.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const mode = async (defaults, agentType, id = 'w-1', substrate = 'claude-code', row = null) => (await PA.surfaceFor({ defaults, agentType, substrate, id, row, readsTree: async () => false })).mode;

test('with no setting a worker and both orchestrators resolve to pass; locked restores the fixed launch; a stage job is locked in both', async () => {
  for (const type of ['coder', 'tester', 'reviewer', 'researcher']) assert.equal(await mode(null, type), 'pass', `${type}, no defaults at all`);
  assert.equal(await mode({ types: { coder: { model: 'x' } }, surface: null }, 'coder'), 'pass', 'a config with other settings and no worker_surface');
  assert.equal(PO.modeFor(null), 'pass', 'the headless and the interactive orchestrator read the same function');
  assert.equal(PO.modeFor({ types: {}, surface: null }), 'pass');

  const locked = { types: {}, surface: 'locked' };
  assert.equal(await mode(locked, 'coder'), 'locked');
  assert.equal(PO.modeFor(locked), 'locked');
  assert.equal(await mode({ types: { coder: { worker_surface: 'locked' } }, surface: null }, 'coder'), 'locked', 'a type that sets it');
  assert.equal(await mode({ types: { coder: { worker_surface: 'locked' } }, surface: null }, 'tester'), 'pass', 'the other types keep the default');

  for (const id of ['scrub-1', 'archreview-1']) {
    assert.equal(await mode(null, 'reviewer', id), 'locked', `${id}: a stage job is locked with no setting`);
    assert.equal(await mode({ types: {}, surface: 'pass' }, 'reviewer', id), 'locked', `${id}: and when the setting says pass`);
  }
  assert.equal(await mode(null, 'coder', 'w-2', 'codex'), 'locked', 'Codex is unchanged');
});

test('a worker whose row records a locked launch stays locked while the config sets nothing; the config decides when it does', async () => {
  const row = { surface: { setting_sources: [] } }; // what a locked launch of an earlier belay wrote
  assert.equal(await mode(null, 'coder', 'w-3', 'claude-code', row), 'locked', 'the surface record says locked');
  assert.equal(await mode(null, 'coder', 'w-3', 'claude-code', { rowToolsRaw: ['Read', 'Edit'] }), 'locked', 'the tools column is an array, as every locked launch wrote it');
  assert.equal(await mode(null, 'coder', 'w-3', 'claude-code', { surface: { setting_sources: ['default'] } }), 'pass', 'a pass row stays pass');
  assert.equal(await mode(null, 'coder', 'w-3', 'claude-code', { rowToolsRaw: { locked: ['Read'], pass: null } }), 'pass', 'a pass launch writes an object');
  assert.equal(await mode({ types: {}, surface: 'pass' }, 'coder', 'w-3', 'claude-code', row), 'pass', 'a setting in the config always decides');
});

test('a tool limit that pass mode does not read is named at the start of the run, with the setting that brings it back', () => {
  const AD = require('../../src/run/agent-defaults.cjs');
  const line = (config) => AD.lostLimitsLine(AD.fromConfig({ found: true, path: 'cfg', config }));
  const tools = ['Read', 'Grep'];
  const said = line({ agents: { coder: { tools }, tester: { tools, worker_surface: 'locked' }, reviewer: { model: 'x' } } });
  assert.match(said, /belay settings agents\.coder\.worker_surface locked/);
  assert.doesNotMatch(said, /tester|reviewer/, 'a locked type keeps its limit, and a type with none has nothing to lose');
  assert.equal(line({ worker_surface: 'locked', agents: { coder: { tools } } }), null);
  assert.equal(line({}), null);
});

test('through the run manager with no setting: a coder is launched in pass mode with no copy of the instructions, a stage job locked with the project\'s, and a coder from a locked launch stays locked', async () => {
  const fwd = (p) => String(p).replace(/\\/g, '/');
  const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-surface-default-'));
  const core = createFakeCore();
  const mgr = (agentDefaults) => createRunManager({ core, dataDir: fwd(path.join(d, 'run')), runId: 'run-d', agentDefaults, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: fwd(path.join(__dirname, 'fixtures', 'user-settings.json')) } });
  const m = mgr(null); const old = mgr({ types: {}, path: null, surface: 'locked' });
  try {
    const main = path.join(d, 'main'); const tree = path.join(d, 'tree');
    fs.mkdirSync(main); fs.mkdirSync(tree);
    fs.writeFileSync(path.join(main, 'CLAUDE.md'), 'project rules\n');
    RI.fixRunInstructions({ dataDir: fwd(path.join(d, 'run')), runId: 'run-d', projectDir: fwd(main) });
    const launched = (id) => {
      const args = JSON.parse(fs.readFileSync(path.join(d, 'run', 'workers', id, 'argv.json'), 'utf8')).spec.args;
      const i = args.indexOf('--append-system-prompt-file');
      return { args, text: i === -1 ? '' : fs.readFileSync(args[i + 1], 'utf8') };
    };
    await m.spawn({ substrate: 'claude-code', worktree: fwd(tree), prompt: 'go', worker_id: 'w-coder', agent_type: 'coder' });
    const coder = launched('w-coder');
    assert.ok(!coder.args.includes('--setting-sources='), 'a pass launch drops the empty setting sources');
    assert.equal(coder.text, '', 'Claude Code loads the files itself');
    await m.spawn({ substrate: 'claude-code', worktree: fwd(tree), prompt: 'go', worker_id: 'scrub-r1' });
    const job = launched('scrub-r1');
    assert.ok(job.args.includes('--setting-sources='), 'a stage job keeps the locked launch');
    assert.match(job.text, /project rules/);
    // A run carried on after an upgrade: a coder that a locked launch wrote is adopted and restarted by a manager with no setting.
    await old.spawn({ substrate: 'claude-code', worktree: fwd(tree), prompt: 'go', worker_id: 'w-old', agent_type: 'coder' });
    await old.stop({ worker_id: 'w-old', mode: 'kill', timeout_ms: 8000 });
    await m.restart({ worker_id: 'w-old', first_turn_timeout_ms: 30000 });
    assert.ok(launched('w-old').args.includes('--setting-sources='), 'it stays locked');
  } finally { await old.shutdown().catch(() => {}); await m.shutdown().catch(() => {}); try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});
