'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// exclusions.test.cjs - what the user leaves out in pass mode (workers.exclude, agents.<type>.exclude): the parser, and the argv and the settings
// file of a pass launch for each of the four kinds, over the fake executable, with the config carried through the run's agent-defaults file.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const AD = require('../../src/run/agent-defaults.cjs');
const EX = require('../../src/run/exclusions.cjs');
const PA = require('../../src/run/pass-argv.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');

test('exclusions: the parser keeps four lists, refuses a wrong shape plainly, and a type adds to the top level', () => {
  const ok = EX.parse({ tools: ['NotebookEdit', 'NotebookEdit'], mcp_servers: ['my-db'], plugins: ['p@m'], instructions: ['C:\\x\\CLAUDE.md'] }, 'workers.exclude');
  assert.deepStrictEqual(ok.value, { tools: ['NotebookEdit'], mcp_servers: ['my-db'], plugins: ['p@m'], instructions: ['C:/x/CLAUDE.md'] });
  assert.deepStrictEqual(EX.parse(undefined, 'x').value, { tools: [], mcp_servers: [], plugins: [], instructions: [] });
  assert.match(EX.parse([], 'workers.exclude').error, /workers\.exclude must be an object/);
  assert.match(EX.parse({ tool: [] }, 'workers.exclude').error, /workers\.exclude\.tool is not a list/);
  assert.match(EX.parse({ tools: 'Bash' }, 'workers.exclude').error, /tools must be a list/);
  assert.match(EX.parse({ plugins: [''] }, 'workers.exclude').error, /non-empty text/);
  assert.match(EX.parse({ mcp_servers: ['mcp__a'] }, 'workers.exclude').error, /name the server/);
  for (const bad of [{ mcp_servers: ['belay'] }, { tools: ['mcp__belay__worker_done'] }, { tools: ['mcp__belay'] }]) assert.match(EX.parse(bad, 'x').error, /belay's own adapter/);
  for (const bad of [{ tools: ['-x'] }, { tools: ['Bash(git push)'] }]) assert.match(EX.parse(bad, 'x').error, /start with "-" or hold spaces/);
  for (const bad of [{ mcp_servers: [' belay'] }, { mcp_servers: ['belay '] }]) assert.match(EX.parse(bad, 'x').error, /belay's own adapter/);
  assert.deepStrictEqual(EX.parse({ mcp_servers: ['claude.ai Gmail'] }, 'x').value.mcp_servers, ['claude.ai Gmail'], 'a server name is written to a settings file, so spaces are fine');
  for (const bad of [{ tools: ['mcp__a__*'] }, { mcp_servers: ['*'] }]) assert.match(EX.parse(bad, 'x').error, /patterns are not supported/);
  assert.match(AD.parseAgentsBlock({ coder: { exclude: { tools: [1] } } }).error, /agents\.coder\.exclude\.tools/);
  assert.match(AD.fromConfig({ found: true, path: 'c.json', config: { workers: { exclude: { servers: [] } } } }).error, /workers\.exclude\.servers is not a list/);
  const defaults = AD.fromConfig({ found: true, path: 'c.json', config: { workers: { exclude: { tools: ['A'] } }, agents: { coder: { exclude: { tools: ['B', 'A'], plugins: ['p@m'] } }, orchestrator: { exclude: { tools: ['C'] } } } } });
  assert.deepStrictEqual(EX.forType(defaults, 'coder').tools, ['A', 'B']);
  assert.deepStrictEqual(EX.forType(defaults, 'tester').tools, ['A']);
  assert.deepStrictEqual(EX.apply(EX.forType(defaults, 'coder')).denied, ['A', 'B']);
});

test('exclusions: from the config file through the agent-defaults file, a pass launch carries each kind, records them, and refuses an excluded tool', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-exclusions-'));
  const sb = { data: fwd(d), worktree: fwd(path.join(d, 'wt')) };
  fs.mkdirSync(sb.worktree, { recursive: true });
  const config = { worker_surface: 'pass', workers: { exclude: { tools: ['NotebookEdit'], mcp_servers: ['my-db', 'claude.ai Gmail'], instructions: ['**/NOTES.md'] } }, agents: { coder: { exclude: { plugins: ['own@m'], tools: ['mcp__srv__tool'] } } } };
  const fromConfig = AD.fromConfig({ found: true, path: 'c.json', config });
  assert.ok(!fromConfig.error, fromConfig.error);
  const file = AD.writeFile(sb.data, fromConfig); // the file the orchestrator's adapter reads; the run manager in it gets the defaults from there
  const defaults = require('../../src/mcp/argv.cjs').parseArgv(['--role', 'orchestrator', '--run', 'run-ex', '--data', sb.data, '--agent-defaults', file]).agentDefaults;
  const onlyTop = AD.writeFile(sb.data, AD.fromConfig({ found: true, path: 'c.json', config: { workers: { exclude: { tools: ['A'] } } } }));
  assert.ok(onlyTop, 'a config with only an exclude block still produces the file');
  const m = createRunManager({ core: createFakeCore(), dataDir: sb.data, runId: 'run-ex', agentDefaults: defaults, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const argvOf = (id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'argv.json'), 'utf8')).spec.args;
  const settingsOf = (id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'settings.json'), 'utf8'));
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-coder', agent_type: 'coder' });
    const args = argvOf('w-coder');
    assert.equal(args[args.indexOf('--disallowedTools') + 1], [...PA.SUBAGENT_TOOLS, 'NotebookEdit', 'mcp__srv__tool'].join(','), 'no tool rule for an excluded server');
    const s = settingsOf('w-coder');
    assert.deepStrictEqual(s.deniedMcpServers, [{ serverName: 'my-db' }, { serverName: 'claude.ai Gmail' }], 'an excluded server is denied by its exact name in the settings file');
    assert.deepStrictEqual(s.enabledPlugins, { 'own@m': false }, 'only the excluded plugin is switched off');
    assert.ok(s.claudeMdExcludes.includes('**/NOTES.md'), 'the excluded instruction file joins the excludes belay already writes');
    const ex = m._worker('w-coder').surface.exclusions;
    assert.ok(ex.includes('mcp server my-db') && ex.includes('mcp server claude.ai Gmail') && ex.some((e) => /^instructions: 1/.test(e)) && !JSON.stringify(ex).includes('NOTES'), 'recorded by name; a path only as a count');
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-tester', agent_type: 'tester' });
    assert.ok(!('enabledPlugins' in settingsOf('w-tester')));
    assert.ok(argvOf('w-tester')[argvOf('w-tester').indexOf('--disallowedTools') + 1].endsWith('NotebookEdit'), 'the top level reaches a tester, the coder\'s own list does not');
    assert.equal(settingsOf('w-tester').deniedMcpServers.length, 2, 'the top-level servers reach a tester too');
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-res', agent_type: 'researcher' }); // a researcher and a reviewer launch in pass mode too: one flag, no repeated name
    const ra = argvOf('w-res'); const rl = ra[ra.indexOf('--disallowedTools') + 1].split(',');
    assert.equal(ra.filter((a) => a === '--disallowedTools').length, 1);
    assert.ok(rl.length === new Set(rl).size && rl.includes('PowerShell') && rl.includes('NotebookEdit') && rl.includes('Agent'), 'agent tools, the type\'s deny list and the exclusions in one value');
    await assert.rejects(() => m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-narrow', allowed_tools: ['Read', 'notebookedit'] }), (e) => e.code === 'E_ARGS' && /notebookedit/.test(e.message), 'a spawn cannot allow a tool the user excluded, in any letter case');
    const PO = require('../../src/run/pass-orchestrator.cjs'); // the headless orchestrator takes the same lists (the top level plus agents.orchestrator.exclude)
    const po = PO.options({ mode: 'pass', dataDir: sb.data, runId: 'run-ex', defaults });
    const oa = require('../../src/run/launch.cjs').orchestratorLaunchArgv({ mcpJsonPath: 'm.json', settingsPath: 's.json', pass: true, disallowed: po.denied });
    assert.deepStrictEqual(po.denied, ['NotebookEdit']);
    assert.deepStrictEqual(PA.settingsFor({ hooks: {} }, po).deniedMcpServers, [{ serverName: 'my-db' }, { serverName: 'claude.ai Gmail' }], 'the headless orchestrator\'s settings file denies the servers too');
    assert.equal(oa[oa.indexOf('--disallowedTools') + 1], 'NotebookEdit');
    assert.equal(oa[oa.length - 2], '--mcp-config', 'belay\'s configuration stays last');
    const refused = PA.checkPass({ tools: ['NotebookEdit', 'mcp__belay__x'] }, { denied: m._worker('w-tester').deniedTools });
    assert.ok(!refused.ok && /NotebookEdit/.test(refused.reason), 'the start check refuses an excluded tool that is still in the init');
    const w2 = m._worker('w-tester');
    assert.deepStrictEqual(w2.deniedServers, ['my-db', 'claude.ai Gmail']);
    const initWith = (names) => ({ tools: ['Read', 'mcp__belay__x'], mcp_servers: names.map((name) => ({ name, status: 'connected' })) });
    const ref2 = PA.checkPass(initWith(['belay', 'claude.ai Gmail']), { deniedServers: w2.deniedServers });
    assert.ok(!ref2.ok && /claude\.ai Gmail/.test(ref2.reason), 'the start check refuses an init that still lists an excluded server');
    assert.ok(PA.checkPass(initWith(['belay', 'other']), { deniedServers: w2.deniedServers }).ok);
  } finally {
    await m.shutdown();
    cleanup(sb.data);
  }
});
