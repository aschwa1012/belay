'use strict';
require('../helpers/tmp.cjs');
// worker-pause-tools.test.cjs — worker_pause and worker_resume at the MCP boundary: the listing, the routes, the caller the adapter records
// (its own identity, never an argument), the refusals, and the answer's shape, through the built adapter over the real core and run manager
// with the fake Claude and fake Codex executables.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const tools = require('../../src/mcp/tools.cjs');
const { launch, sandboxDir, ROOT } = require('./rpc.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const FAKE_CODEX = `${ROOT}/tests/run/fakes/fake-codex.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;

const realRun = (data, codex = false) => launch({
  role: 'orchestrator', data, fake: false, noEmbed: true,
  env: { BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE_CLAUDE, codexExe: codex ? FAKE_CODEX : FAKE_CLAUDE, userSettings: USER_SETTINGS }) },
});
async function start(t, { codex = false } = {}) {
  const data = sandboxDir('pause-tools');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const a = realRun(data, codex);
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  return { a, data, worktree };
}
const spawn = async (a, worktree, substrate = 'claude-code') => {
  const r = await a.call('worker_spawn', { substrate, worktree, prompt: 'go', worker_id: 'w1' });
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  return r.structuredContent;
};
const stateOf = async (a, id) => ((await a.call('status', {})).structuredContent.workers.find((w) => w.id === id) || {}).state;

test('both tools are in the orchestrator listing only, route to the run manager, and are closed to a `by`', () => {
  const orch = tools.toolsFor('orchestrator'), worker = tools.toolsFor('worker');
  for (const n of ['worker_pause', 'worker_resume']) {
    const t = orch.find((x) => x.name === n);
    assert.ok(t, `${n} is listed`);
    assert.strictEqual(tools.routeOf(n).via, 'run');
    assert.ok(!worker.some((x) => x.name === n), `${n} is not in a worker's listing`);
    assert.strictEqual(tools.allows('worker', n), false);
    assert.ok(!Object.keys(t.inputSchema.properties).includes('by'), `${n} offers no by`);
  }
  assert.deepStrictEqual(orch.find((x) => x.name === 'worker_resume').inputSchema.properties.message.type, 'string');
  assert.throws(() => tools.validateArgs('worker_pause', { worker_id: 'w', by: 'operator:1' }, { role: 'orchestrator' }), (e) => e.code === 'E_ARGS' && e.detail.field === 'by' && e.detail.reason === 'unknown_field');
  assert.throws(() => tools.validateArgs('worker_resume', { worker_id: 'w', by: 'x' }, { role: 'orchestrator' }), (e) => e.code === 'E_ARGS' && e.detail.field === 'by');
  assert.throws(() => tools.validateArgs('worker_pause', {}, { role: 'orchestrator' }), /needs worker_id/);
});

test('a worker adapter is refused both tools by role', async (t) => {
  const a = launch({ role: 'worker', workerId: 'w9', run: 'run-1' });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  assert.ok(!(await a.list()).some((x) => x.name === 'worker_pause' || x.name === 'worker_resume'));
  for (const n of ['worker_pause', 'worker_resume']) assert.strictEqual((await a.call(n, { worker_id: 'w1' })).structuredContent.error, 'E_ROLE', n);
});

test('the caller on the pause is the adapter\'s own role and pid; a `by` argument is refused and pauses nothing', { timeout: 90000 }, async (t) => {
  const { a, worktree } = await start(t);
  await spawn(a, worktree);
  const forged = await a.call('worker_pause', { worker_id: 'w1', by: 'operator:1' });
  assert.strictEqual(forged.isError, true);
  assert.strictEqual(forged.structuredContent.error, 'E_ARGS');
  assert.strictEqual(forged.structuredContent.detail.field, 'by');
  assert.notStrictEqual(await stateOf(a, 'w1'), 'paused', 'the refused call paused nothing');
  const p = await a.call('worker_pause', { worker_id: 'w1' });
  assert.strictEqual(p.isError, false, JSON.stringify(p.structuredContent));
  const out = p.structuredContent;
  assert.strictEqual(out.paused_by, `orchestrator:${a.pid}`, 'built from the adapter\'s identity');
  assert.deepStrictEqual([out.paused, out.already, out.state], [true, false, 'paused']);
  assert.strictEqual(out.interrupt.sent, true);
  assert.ok(out.session_id);
  assert.strictEqual(await stateOf(a, 'w1'), 'paused', 'the store agrees');
  const again = (await a.call('worker_pause', { worker_id: 'w1' })).structuredContent;
  assert.deepStrictEqual([again.already, again.paused_by], [true, `orchestrator:${a.pid}`]);
  const badResume = await a.call('worker_resume', { worker_id: 'w1', by: 'x' });
  assert.strictEqual(badResume.structuredContent.error, 'E_ARGS');
  assert.strictEqual(await stateOf(a, 'w1'), 'paused', 'a refused resume resumed nothing');
  const r = await a.call('worker_resume', { worker_id: 'w1', message: 'carry on' });
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  assert.deepStrictEqual([r.structuredContent.resumed, r.structuredContent.resumed_by, r.structuredContent.session_id], [true, `orchestrator:${a.pid}`, out.session_id]);
  assert.strictEqual(await stateOf(a, 'w1'), 'running');
  const notPaused = await a.call('worker_resume', { worker_id: 'w1' });
  assert.deepStrictEqual([notPaused.isError, notPaused.structuredContent.error], [true, 'E_ARGS']);
});

test('a Codex worker is refused both tools through the adapter, naming worker_stop then worker_restart', { timeout: 90000 }, async (t) => {
  const { a, worktree } = await start(t, { codex: true });
  await spawn(a, worktree, 'codex');
  for (const n of ['worker_pause', 'worker_resume']) {
    const r = await a.call(n, { worker_id: 'w1' });
    assert.strictEqual(r.isError, true, n);
    assert.strictEqual(r.structuredContent.error, 'E_SUBSTRATE');
    assert.match(r.structuredContent.message, /pause is not built for Codex.*worker_stop.*worker_restart/);
  }
});
