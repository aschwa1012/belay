'use strict';
require('../helpers/tmp.cjs');
// global-instructions.test.cjs — the worker_surface setting: how it reaches the adapter, what overrides what, where the user's own Claude Code
// config lies, and what `belay status` says of the instruction files. The user's global file is Claude Code's to load; belay copies it nowhere.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RI = require('../../src/run/run-instructions.cjs');
const WS = require('../../src/run/worker-surface.cjs');

test('worker_surface reaches the adapter through agent-defaults.json (top level alone, with a type key, a type override)', () => {
  const AD = require('../../src/run/agent-defaults.cjs');
  const { parseArgv } = require('../../src/mcp/argv.cjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-global-'));
  try {
    const hop = (config) => {
      const mine = AD.fromConfig({ found: true, path: 'cfg', config });
      const file = AD.writeFile(d, mine);
      return file ? parseArgv(['--role', 'orchestrator', '--run', 'run-g', '--data', `${d}/store`, '--agent-defaults', file]).agentDefaults : null;
    };
    const top = hop({ worker_surface: 'locked' });
    assert.equal(WS.forType(top, 'coder'), 'locked', 'top level alone writes the file and the adapter reads it');
    assert.equal(WS.anyPass(top), false);
    const both = hop({ worker_surface: 'pass', agents: { coder: { model: 'claude-sonnet-5-5', worker_surface: 'locked' } } });
    assert.equal(WS.forType(both, 'coder'), 'locked');
    assert.equal(WS.forType(both, 'tester'), 'pass');
    assert.equal(hop({}), null, 'a default config writes no file');
    assert.equal(WS.anyPass(AD.fromConfig({ found: true, path: 'cfg', config: { agents: { coder: { worker_surface: 'locked' } } } })), true, 'the other types keep the default');
    assert.equal(WS.configDir({ home: 'D:\\home\\x', env: {} }), 'D:/home/x/.claude');
    assert.equal(WS.configDir({ home: 'D:/h', env: { CLAUDE_CONFIG_DIR: 'D:/cfg' } }), 'D:/cfg');
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});

test('the status line names who gets the frozen project file and who loads its own', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-global-'));
  try {
    fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'project rules\n');
    const line = (runId, modes) => { RI.fixRunInstructions({ dataDir: d, runId, projectDir: d, ...modes }); return RI.statusLine(RI.summary(d, runId)); };
    assert.doesNotMatch(line('locked', {}), /load/, 'a locked run is told nothing of the other cases');
    assert.match(line('orch', { orchestratorPass: true }), /the orchestrator loads its own files/);
    assert.match(line('workers', { workersPass: true }), /other workers load their own files/);
    fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'edited\n');
    assert.match(line('locked', { workersPass: true, orchestratorPass: true }), /CLAUDE\.md from the project folder.*other workers load their own files; the orchestrator loads its own/, 'a run carried on with another surface');
    assert.equal(fs.readFileSync(RI.readFrozen(d, 'locked').file, 'utf8'), 'project rules\n', 'and the first freeze');
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
});
