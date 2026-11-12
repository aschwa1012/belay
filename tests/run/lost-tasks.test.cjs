'use strict';
require('../helpers/tmp.cjs');
// lost-tasks.test.cjs — the first text of a turn belay starts after a break (resume after a pause, restart, a Codex resume turn) states which tasks
// the worker no longer holds, and never tells it to continue one, nor shows it another worker's lease. A worker that lost nothing reads the text it
// always read, byte for byte. The fake executables record what they read; the fake core's lease map moves a lease the way a task_assign does.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup(t, runId, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-lost-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const stdin = fwd(path.join(d, 'codex-stdin.txt'));
  const vars = { FAKE_RECV_FILE: recv, FAKE_CODEX_PROMPT_FILE: stdin, BELAY_TEST_MODE: '1', ...env };
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const codexRead = () => (fs.existsSync(stdin) ? fs.readFileSync(stdin, 'utf8') : '');
  return { core, m, worktree: fwd(path.join(d, 'wt')), received, codexRead };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
const give = (core, task, holder) => core.leases.set(task, { id: `L-${holder}-${task}`, task_id: task, holder, holder_role: 'worker', released_at: null });
const afterFirst = (received, n) => until(() => received().length > n && received()[received().length - 1]);

test('resume after a pause, the task reassigned meanwhile: the first text says it is no longer the worker\'s, and does not say to continue it', async (t) => {
  const { core, m, worktree, received } = setup(t, 'run-lost-pause');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', task_id: 'T' });
  await m._waitTurn('w1', 20000);
  await m.pause({ worker_id: 'w1', by: 'operator:1' });
  give(core, 'T', 'w2');
  const n = received().length;
  await m.resume({ worker_id: 'w1', by: 'operator:1' });
  const text = (await afterFirst(received, n)).text;
  assert.match(text, /Task T \(its lease is now held by w2\) is no longer yours\./);
  assert.match(text, /You hold no task now\./);
  assert.doesNotMatch(text, /continue your task|Continue from where/i, 'it is not told to go on with a task it lost');
  assert.doesNotMatch(text, /state assigned|lease-/, "another worker's lease is not shown to it");
  assert.equal(m._worker('w1').taskId, null, 'the record no longer points at the lost task');
});

test('restart, the task reassigned meanwhile: the first text states the loss and does not tell it to continue', async (t) => {
  const { core, m, worktree, received } = setup(t, 'run-lost-restart');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', task_id: 'T' });
  await m._waitTurn('w1', 20000);
  give(core, 'T', 'w2');
  const n = received().length;
  await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  const text = (await afterFirst(received, n)).text;
  assert.match(text, /^You were interrupted and resumed\.\n\nbelay: Task T \(its lease is now held by w2\) is no longer yours\./);
  assert.doesNotMatch(text, /Continue from where|state assigned|lease-/);
});

test('a worker holding two tasks that lost one: the lost one is named, the other is named as still its own and is the one it goes on with', async (t) => {
  const { core, m, worktree, received } = setup(t, 'run-lost-two');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', task_id: 'T' });
  await m._waitTurn('w1', 20000);
  give(core, 'U', 'w1');
  assert.equal(m.retask({ worker_id: 'w1', task_id: 'U', spec: 'second' }), true); // a task_assign of U to the live worker
  give(core, 'T', 'w2');
  const n = received().length;
  await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  const text = (await afterFirst(received, n)).text;
  assert.match(text, /Task T \(its lease is now held by w2\) is no longer yours\./);
  assert.match(text, /You still hold U; that work is yours\./);
  assert.match(text, /Continue from where you left off\./);
  assert.match(text, /\ntask U state assigned/, 'the resume line is the one of the task it still holds');
  assert.doesNotMatch(text, /\ntask T state assigned/);
  assert.equal(m._worker('w1').taskId, 'U');
});

test('a worker that lost nothing reads exactly the text it read before (resume after a pause, and restart)', async (t) => {
  const { m, worktree, received } = setup(t, 'run-lost-none');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', task_id: 'T' });
  await m._waitTurn('w1', 20000);
  await m.pause({ worker_id: 'w1', by: 'operator:1' });
  let n = received().length;
  await m.resume({ worker_id: 'w1', by: 'operator:1' });
  const resumed = (await afterFirst(received, n)).text;
  assert.ok(resumed.startsWith('I paused you a moment ago and the pause is over. Please continue your task from where you left off.\n\ntask T state assigned'), resumed);
  assert.doesNotMatch(resumed, /belay: |no longer yours/);
  await m._waitTurn('w1', 20000);
  n = received().length;
  await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  const restarted = (await afterFirst(received, n)).text;
  assert.ok(restarted.startsWith('You were interrupted and resumed. Continue from where you left off.\n\ntask T state assigned'), restarted);
  assert.doesNotMatch(restarted, /belay: |no longer yours/);
});

test('a Codex resume turn after the task moved: the turn\'s text states the loss', async (t) => {
  const { core, m, worktree, codexRead } = setup(t, 'run-lost-codex', { FAKE_CODEX_TURN_MS: '100' });
  await m.spawn({ substrate: 'codex', worktree, prompt: 'build it', worker_id: 'w1', task_id: 'T' });
  await m.wait({ worker_ids: ['w1'], timeout_ms: 20000 });
  assert.ok(await m._waitExit('w1', 20000));
  await m._worker('w1').queue;
  give(core, 'T', 'w2');
  await m.message({ worker_id: 'w1', text: 'any news?' });
  await until(() => /any news?/.test(codexRead())); // the turn's own text arrives, then the content is asserted: a regression fails at once with a diff
  assert.match(codexRead(), /any news\?\n\nbelay: Task T \(its lease is now held by w2\) is no longer yours\./);
});

test('resume after a mid-turn pause (the park interrupted a running turn), the task reassigned meanwhile: the interrupt wording is kept, the task is not to be continued', async (t) => {
  const { core, m, worktree, received } = setup(t, 'run-lost-park', { FAKE_ANSWER_DELAY_MS: '8000' });
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', task_id: 'T' });
  await until(() => received().length >= 1);
  const p = await m.pause({ worker_id: 'w1', by: 'operator:1' });
  assert.equal(p.interrupted, true);
  give(core, 'T', 'w2');
  const n = received().length;
  await m.resume({ worker_id: 'w1', by: 'operator:1' });
  const text = (await afterFirst(received, n)).text;
  assert.match(text, /^I paused you a moment ago/);
  assert.match(text, /Task T \(its lease is now held by w2\) is no longer yours\./);
  assert.doesNotMatch(text, /continue your task|re-running that call|state assigned|lease-/i);
  assert.equal(m._worker('w1').taskId, null);
});

test('lost-tasks.add: a task a caller names is compared with its current lease at the next relaunch and named lost', async () => {
  const LT = require('../../src/run/lost-tasks.cjs');
  const leases = new Map([['T', { holder: 'w2', holder_role: 'worker', released_at: null }], ['U', { holder: 'w1', holder_role: 'worker', released_at: null }]]);
  const core = { task: { get: async ({ task_id }) => ({ state: 'assigned', lease: leases.get(task_id) }) } };
  const w = { id: 'w1', taskId: 'U' };
  LT.add(w, 'T');
  await LT.apply(w, core);
  assert.deepEqual(w.lostTasks.map((x) => x.task_id), ['T']);
  assert.match(w.lostNote, /Task T \(its lease is now held by w2\) is no longer yours\. Do not continue it.* You still hold U; that work is yours\./);
  assert.equal(w.taskId, 'U');
  leases.set('T', { holder: 'w1', holder_role: 'worker', released_at: null }); // given back to it: nothing lost
  await LT.apply(w, core);
  assert.equal(w.lostNote, '');
});
