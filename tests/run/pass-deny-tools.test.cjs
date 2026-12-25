'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// pass-deny-tools.test.cjs - worker_surface "pass": a type's deny list and a spawn's narrowing, driven over the fake executable.
// The locked launch of a researcher (its six-tool ceiling and web tools) is pinned by the existing tool-policy and surface tests.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const PA = require('../../src/run/pass-argv.cjs');
const AD = require('../../src/run/agent-defaults.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pass-deny-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: fwd(d), worktree: fwd(path.join(d, 'wt')) };
}
const mgr = (sb, core, agentDefaults) => createRunManager({
  core, dataDir: sb.data, runId: 'run-deny', agentDefaults,
  paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') },
});
const PASS = { types: {}, path: null, surface: 'pass' };
const argvOf = (sb, id) => JSON.parse(fs.readFileSync(path.join(sb.data, 'workers', id, 'argv.json'), 'utf8')).spec.args;
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('pass: a researcher launches in pass mode with commands and without the edit tools, is told to change nothing, and its start check refuses an edit tool in the init', async () => {
  const sb = sandbox();
  const core = createFakeCore(); const m = mgr(sb, core, PASS); let c = null;
  const RES = 'Read,Glob,Grep,WebFetch,WebSearch'; // the researcher's locked list
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-res', agent_type: 'researcher' });
    const check = () => {
      const args = argvOf(sb, 'w-res');
      assert.ok(!args.includes('--tools') && !args.includes('--strict-mcp-config'), 'a researcher is no longer locked in pass mode');
      assert.equal(after(args, '--disallowedTools'), [...PA.SUBAGENT_TOOLS, 'Edit', 'Write', 'NotebookEdit'].join(','));
    };
    check();
    assert.match(m._worker('w-res').firstMessage, /change nothing in the project/);
    await m.restart({ worker_id: 'w-res' });
    check(); // a relaunch computes it again
    // a researcher on a review task is still pass mode, and launches on the user source only, with its deny list and no --tools
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-flip', agent_type: 'researcher' });
    core.task.get = async ({ task_id }) => ({ id: task_id, acceptance: { verdict: true } });
    m._worker('w-flip').taskId = 't-review';
    await m.restart({ worker_id: 'w-flip', first_turn_timeout_ms: 30000 });
    const flip = argvOf(sb, 'w-flip');
    assert.equal(after(flip, '--setting-sources'), 'user');
    assert.ok(!flip.includes('--tools') && /NotebookEdit/.test(after(flip, '--disallowedTools')));
    // a launch by an adapter whose config is locked (the one way left to a locked launch of a pass worker) uses the researcher's locked
    // list, never the six; a narrowing with nothing in that list refuses the launch
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-empty', agent_type: 'researcher', allowed_tools: ['Bash'] });
    await m.stop({ worker_id: 'w-res', mode: 'kill', timeout_ms: 8000 });
    await m.stop({ worker_id: 'w-empty', mode: 'kill', timeout_ms: 8000 });
    c = mgr(sb, core, { types: {}, path: null, surface: 'locked' });
    await c.restart({ worker_id: 'w-res', first_turn_timeout_ms: 30000 });
    assert.equal(after(argvOf(sb, 'w-res'), '--tools'), RES);
    await assert.rejects(() => c.restart({ worker_id: 'w-empty', first_turn_timeout_ms: 30000 }), (e) => e.code === 'E_ARGS' && /Bash/.test(e.message));
    process.env.FAKE_SURFACE = 'six-tools'; // lists Edit
    await assert.rejects(
      () => m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-res2', agent_type: 'researcher' }),
      (e) => e.code === 'E_NO_READY' && /Edit/.test(e.detail.reason),
    );
    delete process.env.FAKE_SURFACE;
    assert.deepStrictEqual(AD.parseAgentsBlock({ researcher: { deny_tools: [] }, coder: { deny_tools: ['NotebookEdit'] } }).value, { researcher: { deny_tools: [] }, coder: { deny_tools: ['NotebookEdit'] } });
    assert.match(AD.parseAgentsBlock({ coder: { deny_tools: ['mcp__x__y'] } }).error, /built-in tool name/);
    assert.match(AD.parseAgentsBlock({ orchestrator: { deny_tools: ['Bash'] } }).error, /not a setting/, 'the orchestrator has no deny list: it is refused');
  } finally {
    delete process.env.FAKE_SURFACE;
    if (c) await c.shutdown();
    await m.shutdown();
    cleanup(sb.data);
  }
});

test('pass: a spawn narrows the built-ins with --tools, any name, kept across a relaunch and an adoption; a denied name is refused', async () => {
  const sb = sandbox(); const core = createFakeCore();
  const a = mgr(sb, core, PASS); let b = null; let d = null;
  try {
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-n', allowed_tools: ['Read', 'NotebookEdit', 'mcp__belay'] });
    assert.equal(after(argvOf(sb, 'w-n'), '--tools'), 'Read,NotebookEdit', 'any built-in name narrows, in the order given');
    assert.ok(argvOf(sb, 'w-n').includes('mcp__belay'), 'an mcp__ name only pre-approves');
    assert.match(require('../../src/run/task-body.cjs').toolsLine(a._worker('w-n')), /Read, NotebookEdit.*skills need the Skill tool/s);
    await a.restart({ worker_id: 'w-n' });
    assert.equal(after(argvOf(sb, 'w-n'), '--tools'), 'Read,NotebookEdit');
    await a.stop({ worker_id: 'w-n', mode: 'kill', timeout_ms: 8000 });
    b = mgr(sb, core, PASS); // a second adapter adopts it from the row
    await b.restart({ worker_id: 'w-n', first_turn_timeout_ms: 30000 });
    assert.equal(after(argvOf(sb, 'w-n'), '--tools'), 'Read,NotebookEdit', 'the row carries the narrowing');
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-all' });
    assert.ok(!argvOf(sb, 'w-all').includes('--tools'), 'no narrowing, no --tools');
    await assert.rejects(() => a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-bad', allowed_tools: ['Read', 'Agent'] }), (e) => e.code === 'E_ARGS' && /denies/.test(e.message));
    await assert.rejects(() => a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-bad2', agent_type: 'researcher', allowed_tools: ['edit'] }), (e) => e.code === 'E_ARGS' && /edit/.test(e.message), 'a denied name in another case is refused too');
    await assert.rejects(() => a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-bad3', allowed_tools: ['Read', '--setting-sources=user'] }), (e) => e.code === 'E_ARGS' && /not a built-in tool name/.test(e.message), 'a Claude Code option is refused, never passed on');
    // a locked launch of a narrowed pass worker uses the intersection of the narrowing and its type's locked list: never Edit, Write or Bash here
    await a.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'w-nf', allowed_tools: ['Read', 'NotebookEdit'] });
    await a.stop({ worker_id: 'w-nf', mode: 'kill', timeout_ms: 8000 });
    d = mgr(sb, core, { types: {}, path: null, surface: 'locked' });
    await d.restart({ worker_id: 'w-nf', first_turn_timeout_ms: 30000 });
    assert.equal(after(argvOf(sb, 'w-nf'), '--tools'), 'Read');
    assert.doesNotMatch(require('../../src/run/task-body.cjs').toolsLine(d._worker('w-nf')), /Edit|Bash/, 'the first message names what it launches with');
  } finally {
    if (d) await d.shutdown();
    if (b) await b.shutdown();
    await a.shutdown();
    cleanup(sb.data);
  }
});
