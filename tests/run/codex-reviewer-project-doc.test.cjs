'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// A Codex REVIEWER reads a tree a coder wrote, so it is launched with the project doc turned off (project_doc_max_bytes=0): the tree's AGENTS.md is not its
// instructions. Any other Codex worker keeps its argv. Asserted on the argv the fake executable is launched with; the key's effect on a real Codex is not measured here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L = require('../../src/run/launch.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').split(path.sep).join('/');
const OFF = 'project_doc_max_bytes=0';
const count = (argv) => argv.filter((a) => a === OFF).length;

test('codexLaunchArgv and codexResumeArgv carry the project-doc override only when asked, as one -c pair before the prompt', () => {
  const base = { worktree: 'C:/w', adapterArgs: ['a.cjs'], prompt: 'p', model: 'm', threadId: 't1' };
  for (const f of [L.codexLaunchArgv, L.codexResumeArgv]) {
    assert.strictEqual(count(f(base)), 0);
    const on = f({ ...base, noProjectDoc: true });
    assert.strictEqual(count(on), 1);
    assert.strictEqual(on[on.indexOf(OFF) - 1], '-c');
    assert.ok(on.indexOf(OFF) < on.indexOf('--'));
  }
});

test('a spawned Codex reviewer is launched with the project doc off, and a Codex coder or a resumed reviewer as the argv says', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-doc-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const m = createRunManager({ core: createFakeCore(), dataDir: data, runId: 'run-cxd', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json').split(path.sep).join('/') } });
  const argsOf = (id) => JSON.parse(fs.readFileSync(`${data}/workers/${id}/argv.json`, 'utf8')).spec.args;
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'rev1', agent_type: 'reviewer' });
    assert.strictEqual(count(argsOf('rev1')), 1, 'a Codex reviewer takes no instructions from the tree it judges');
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'cod1', agent_type: 'coder' });
    assert.strictEqual(count(argsOf('cod1')), 0, 'a Codex coder keeps the project doc of its own tree');
  } finally { await m.shutdown().catch(() => {}); cleanup(data); }
});

test('any Codex worker spawned for a review task, whatever its agent_type, is launched with the project doc off; one for another task is not', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cx-doc2-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const base = createFakeCore();
  const core = { ...base, task: { ...base.task, async get(a) { const t = await base.task.get(a); return a.task_id === 'rv-task' ? { ...t, acceptance: { verdict: true } } : t; } } };
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxd2', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json').split(path.sep).join('/') } });
  const argsOf = (id) => JSON.parse(fs.readFileSync(`${data}/workers/${id}/argv.json`, 'utf8')).spec.args;
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'tst1', agent_type: 'tester', task_id: 'rv-task' });
    assert.strictEqual(count(argsOf('tst1')), 1, 'a tester spawned to review reads the coder\'s tree');
    assert.ok(fs.existsSync(`${data}/workers/tst1/no-project-doc`), 'the marker a relaunch reads');
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'tst2', agent_type: 'tester', task_id: 'work-task' });
    assert.strictEqual(count(argsOf('tst2')), 0);
    assert.ok(!fs.existsSync(`${data}/workers/tst2/no-project-doc`));
  } finally { await m.shutdown().catch(() => {}); cleanup(data); }
});
