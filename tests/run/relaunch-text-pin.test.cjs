'use strict';
require('../helpers/tmp.cjs');
// relaunch-text-pin.test.cjs — a worker that lost nothing reads, byte for byte, the first text it read before belay named lost tasks. The fixture
// (tests/fixtures/relaunch-texts/base-311e10ad5.json) holds every relaunch first text as the code before that change wrote it (less the resume line's dropped "Recover context" tail), with ids, paths and
// long numbers normalised: a resume between turns, a restart, a restart holding two tasks, the replace branch, a resume after a mid-turn park and a
// Codex resume turn. Real core and run manager, the fake executables. FULL equality, not a prefix.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const PINNED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'relaunch-texts', 'base-311e10ad5.json'), 'utf8'));
const RUN = 'pin-run';
const norm = (s) => String(s).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/[A-Za-z]:[\\/][^\s"]*/g, '<path>').replace(/\d{6,}/g, '<n>');

async function rig(t, env = {}) {
  const dir = sandbox();
  const recv = fwd(path.join(dir, 'recv.jsonl'));
  const cx = fwd(path.join(dir, 'codex-prompt.txt'));
  const vars = { FAKE_RECV_FILE: recv, FAKE_CODEX_PROMPT_FILE: cx, BELAY_TEST_MODE: '1', ...env };
  Object.assign(process.env, vars);
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
  await core.run.attach({ adapter_pid: process.pid });
  const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  const callCore = async (dotted, a) => { const [ns, fn] = dotted.split('.'); return core[ns][fn](a); };
  const compose = createCompose({ callCore, manager: () => m, dataDir: dir, runId: RUN });
  t.after(async () => {
    try { await m.shutdown(); } catch { /* */ }
    try { await core.shutdownOwner(); } catch { /* */ }
    await core.close(); cleanup(dir);
    for (const k of Object.keys(vars)) delete process.env[k];
  });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const codexRead = () => (fs.existsSync(cx) ? fs.readFileSync(cx, 'utf8') : '');
  return { core, m, compose, received, codexRead, wt: fwd(wt) };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
}
const after = (r, n) => until(() => r.received().length > n && r.received()[r.received().length - 1]);

test('a worker that lost nothing: resume between turns, restart, restart holding two tasks and the replace branch read the pinned text exactly', async (t) => {
  const r = await rig(t);
  const T = await r.core.task.create({ spec: 'do T', files_owned: ['a.js'] });
  const U = await r.core.task.create({ spec: 'do U', files_owned: ['b.js'] });
  await r.m.spawn({ substrate: 'claude-code', worktree: r.wt, prompt: 'go', worker_id: 'w1', task_id: T.id });
  await r.m._waitTurn('w1', 20000);
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  let n = r.received().length;
  await r.m.resume({ worker_id: 'w1', by: 'orchestrator:1' });
  assert.equal(norm((await after(r, n)).text), PINNED['resume-between']);
  await r.m._waitTurn('w1', 20000);
  n = r.received().length;
  await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  assert.equal(norm((await after(r, n)).text), PINNED.restart);
  await r.compose.assign({ task_id: U.id, worker_id: 'w1', deliver: false });
  n = r.received().length;
  await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  assert.equal(norm((await after(r, n)).text), PINNED['restart-two-held']);
  await r.m.pause({ worker_id: 'w1', by: 'operator:1' });
  r.m._worker('w1').sessionId = null; // the seam to the replace branch (a failed --resume falls back to it)
  n = r.received().length;
  await r.m.resume({ worker_id: 'w1', by: 'operator:1' });
  assert.equal(norm((await after(r, n)).text), PINNED['resume-replace']);
});

test('a worker that lost nothing: a resume after a mid-turn park reads the pinned text exactly', async (t) => {
  const r = await rig(t, { FAKE_ANSWER_DELAY_MS: '8000' });
  const T = await r.core.task.create({ spec: 'do T', files_owned: ['a.js'] });
  await r.m.spawn({ substrate: 'claude-code', worktree: r.wt, prompt: 'go', worker_id: 'w1', task_id: T.id });
  await until(() => r.received().length >= 1);
  const p = await r.m.pause({ worker_id: 'w1', by: 'operator:1' });
  assert.equal(p.interrupted, true);
  const n = r.received().length;
  await r.m.resume({ worker_id: 'w1', by: 'operator:1' });
  assert.equal(norm((await after(r, n)).text), PINNED['resume-midturn']);
});

test('a worker that lost nothing: a Codex resume turn reads the pinned text exactly', async (t) => {
  const r = await rig(t, { FAKE_CODEX_TURN_MS: '100' });
  const T = await r.core.task.create({ spec: 'do T', files_owned: ['a.js'] });
  await r.m.spawn({ substrate: 'codex', worktree: r.wt, prompt: 'build it', worker_id: 'w1', task_id: T.id });
  await r.m.wait({ worker_ids: ['w1'], timeout_ms: 20000 });
  await r.m._waitExit('w1', 20000);
  await r.m._worker('w1').queue;
  const before = r.codexRead().length;
  await r.m.message({ worker_id: 'w1', text: 'any news?' });
  await until(() => /any news/.test(r.codexRead().slice(before)));
  await r.m.wait({ worker_ids: ['w1'], timeout_ms: 20000 }).catch(() => {});
  assert.equal(norm(r.codexRead().slice(before)), PINNED['codex-turn']);
});
