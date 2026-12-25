'use strict';
require('../helpers/tmp.cjs');
// stand-down.test.cjs — a worker whose task moved to another worker (or was cancelled) is told, and a running turn is cut, BEFORE the new holder
// is sent the task. The real run manager drives the fake executables through the real compose (task_assign, task_cancel); the core is a stub that
// answers what the real one answers (old_lease on a reassign, released_lease on a cancel). The fake has no file-writing tool, so "writes nothing
// after" is shown by its own record: the notice was read with no turn running (in_turn false), the cut turn's result was error_during_execution, and
// the turn count did not move until the notice. Bounds are shortened with BELAY_INTERRUPT_MS (test mode), never slept through.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createRunManager } = require('../../src/run/index.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const SD = require('../../src/run/stand-down.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const CORES = new WeakMap(); // manager -> the fake core it runs on
// The store as it is after the reassign: the task's current lease is L2, w2's (the stand-down reads it before it does anything).
const moved = (core, over = {}) => ({ ...core, task: { ...core.task, get: async ({ task_id }) => ({ id: task_id, state: 'assigned', lease: { id: 'L2', holder: 'w2', holder_role: 'worker', released_at: null }, ...over }) } });

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup(t, runId, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-standdown-'));
  for (const w of ['wt1', 'wt2']) fs.mkdirSync(path.join(d, w));
  const gate = fwd(path.join(d, 'gate'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, FAKE_CODEX_PROMPT_FILE: fwd(path.join(d, 'codex-in.txt')), BELAY_TEST_MODE: '1', ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate, FAKE_CODEX_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  CORES.set(m, core);
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { m, d, codexIn: fwd(path.join(d, 'codex-in.txt')), wt: (n) => fwd(path.join(d, `wt${n}`)), received, release: () => fs.writeFileSync(gate, 'go') };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
const seen = (received, re) => until(() => received().find((r) => re.test(r.text || '')));

// A manager that logs every message and stop in order, with what the target worker looked like when the call was made.
function logged(m, over = {}) {
  const log = [];
  const mgr = {
    ...m,
    message: async (a) => { log.push({ call: 'message', to: a.worker_id, interrupt: !!a.interrupt, stand_down: a.stand_down, text: a.text }); const r = await m.message(a); log.push({ call: 'message.done', to: a.worker_id, r }); return r; },
    stop: async (a) => { log.push({ call: 'stop', to: a.worker_id, by: a.by }); const r = await m.stop(a); log.push({ call: 'stop.done', to: a.worker_id, r }); return r; },
  };
  mgr.standDown = (a) => SD.standDown(mgr, { core: moved(CORES.get(m), over) }, a); // the real stand-down over the logging calls
  return { log, mgr };
}
// A manager stub whose stand-down is the real one over it (stand-down.cjs), on a stub worker record.
const stubWorker = (o = {}) => ({ id: 'w1', substrate: 'claude-code', child: {}, settled: false, state: 'running', turnEnded: true, bgTasks: new Map(), worktree: null, ...o });
function withSD(mgr) { mgr.standDown = (a) => SD.standDown(mgr, { core: moved(createFakeCore()) }, a); return mgr; }
function composeOver(mgr, task = {}) {
  const callCore = async (method, a) => {
    if (method === 'task.assign') return { task: { id: a.task_id, spec: 'do it', state: 'assigned', ...task }, new_lease: { id: 'L2', holder: a.worker_id }, old_lease: { id: 'L1', holder: 'w1', holder_role: 'worker', released_at: null } };
    if (method === 'task.get') return { id: a.task_id, spec: 'do it', state: 'assigned', ...task, lease: { id: 'L2', holder: 'w2', holder_role: 'worker', released_at: null } };
    if (method === 'continuity.resumeLine') return { text: `task ${a.task_id} lease=L2.` };
    throw new Error(`unexpected ${method}`);
  };
  return createCompose({ callCore, manager: () => mgr });
}
const idx = (log, pred) => log.findIndex(pred);

test('reassign mid-turn: w1 turn is cut, it reads the notice with no turn running, and only then is w2 sent the task', async (t) => {
  const { m, wt, received, release } = setup(t, 'run-sd-mid', { gated: true });
  await m.spawn({ substrate: 'claude-code', worktree: wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  await m.spawn({ substrate: 'claude-code', worktree: wt(2), prompt: 'wait', worker_id: 'w2' });
  const w1 = m._worker('w1');
  assert.equal(w1.turnEnded, false, 'w1 is mid-turn');
  const { log, mgr } = logged(m);
  const pending = composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
  await seen(received, /no longer yours/); release(); // the gate holds every answer: the notice turn answers once it is open
  const out = await pending;
  assert.equal(out.previous_holder.how, 'interrupted');
  assert.equal(out.stood_down, undefined, 'the field does not clash with a task row\'s handoff.stood_down');
  assert.equal(out.delivered.sent, true);
  const told = idx(log, (e) => e.call === 'message.done' && e.to === 'w1');
  const sent = idx(log, (e) => e.call === 'message' && e.to === 'w2');
  assert.ok(told >= 0 && sent > told, 'the new holder was sent the task only after the old holder was stood down');
  assert.equal(log.find((e) => e.call === 'message' && e.to === 'w1').stand_down, true, 'so the end of the cut turn wakes (quiet-turn.cjs)');
  const cut = log[told].r.interrupt;
  assert.equal(cut.applied, true); assert.equal(cut.turn_result, 'error_during_execution', 'the cut turn ended by the interrupt');
  const rec = await seen(received, /no longer yours/);
  assert.equal(rec.in_turn, false, 'w1 read the notice with no turn running');
  assert.match(rec.text, /lease moved to w2/);
  assert.equal(w1.turns, 2, 'the cut turn and the notice turn have ended before w2 was sent anything');
  assert.equal(log.filter((e) => e.call === 'stop').length, 0, 'nothing was stopped');
  assert.match(log[sent].text, /Task: do it/);
});

test('reassign between turns: w1 is told, nothing is cut, then w2 is sent the task', async (t) => {
  const { m, wt, received } = setup(t, 'run-sd-idle');
  await m.spawn({ substrate: 'claude-code', worktree: wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  await m.spawn({ substrate: 'claude-code', worktree: wt(2), prompt: 'wait', worker_id: 'w2' });
  await m._waitTurn('w1', 20000);
  const { log, mgr } = logged(m);
  const out = await composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(out.previous_holder.how, 'told');
  assert.equal(log.find((e) => e.call === 'message.done' && e.to === 'w1').r.interrupt.applied, false, 'no turn to cut');
  assert.ok(idx(log, (e) => e.call === 'message' && e.to === 'w2') > idx(log, (e) => e.call === 'message.done' && e.to === 'w1'));
  assert.equal((await seen(received, /no longer yours/)).in_turn, false);
});

test('cancel mid-turn: the holder is interrupted and told its task was cancelled', async (t) => {
  const { m, wt, received, release } = setup(t, 'run-sd-cancel', { gated: true });
  await m.spawn({ substrate: 'claude-code', worktree: wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  const { log, mgr } = logged(m, { state: 'cancelled', lease: null, results: { cancelled: { reason: 'not needed' } } });
  const c = createCompose({ callCore: async () => ({ task: { id: 't1', state: 'cancelled' }, released_lease: { id: 'L1', holder: 'w1', holder_role: 'worker' }, files_released: [] }), manager: () => mgr });
  CORES.get(m).leases.delete('t1'); // the cancel released the lease, as the real core does
  const pending = c.cancel({ task_id: 't1', reason: 'not needed' });
  await seen(received, /was cancelled \(not needed\)/); release();
  const out = await pending;
  assert.equal(out.previous_holder.how, 'interrupted');
  assert.equal(out.notified.sent, true);
  assert.match(m._worker('w1').lostNote, /Task t1 \(cancelled: not needed\) is no longer yours/, 'its next resume names the cancelled task');
  assert.equal(m._worker('w1').taskId, null);
  const rec = await seen(received, /was cancelled \(not needed\)/);
  assert.equal(rec.in_turn, false);
  assert.equal(log.filter((e) => e.call === 'stop').length, 0);
  release();
});

test('an old holder that does not answer the interrupt is stopped, never left running, and w2 is sent the task after', async (t) => {
  const { m, wt, release } = setup(t, 'run-sd-noanswer', { gated: true, FAKE_IGNORE_INTERRUPT: '1', BELAY_INTERRUPT_MS: '300' });
  await m.spawn({ substrate: 'claude-code', worktree: wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  await m.spawn({ substrate: 'claude-code', worktree: wt(2), prompt: 'wait', worker_id: 'w2' });
  const { log, mgr } = logged(m);
  const out = await composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(out.previous_holder.how, 'stopped');
  assert.equal(log.find((e) => e.call === 'stop').by, 'reassign');
  assert.ok(await m._waitExit('w1', 20000), 'the old holder process is gone');
  assert.ok(idx(log, (e) => e.call === 'message' && e.to === 'w2') > idx(log, (e) => e.call === 'stop.done' && e.to === 'w1'), 'the task went to w2 only after w1 was stopped');
  assert.equal(out.delivered.sent, true);
  release();
});

test('an old holder that cannot be stood down withholds the task from the new holder and says how to stop it', async () => {
  const sent = [];
  const mgr = withSD({ _worker: () => stubWorker(), message: async (a) => { if (a.worker_id === 'w1') { const e = new Error('pipe broke'); e.code = 'E_SUBSTRATE'; throw e; } sent.push(a); return { channel: 'stdin' }; }, stop: async () => { const e = new Error('kill refused'); e.code = 'E_KILL'; throw e; } });
  const out = await composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(out.previous_holder.how, 'failed');
  assert.equal(out.delivered.sent, false);
  assert.match(out.delivered.reason, /w1 could not be stood down.*may still be writing.*belay worker kill w1.*leased to w2, which has NOT been told/);
  assert.doesNotMatch(out.delivered.reason, /worker_stop/, 'the remedy is not the call that just failed');
  assert.equal(sent.length, 0, 'the new holder was sent nothing');
});

test('Codex: mid-turn the process is stopped (no interrupt channel); between turns a plain notice is the resume', async (t) => {
  const mid = setup(t, 'run-sd-codex-mid', { gated: true });
  await mid.m.spawn({ substrate: 'codex', worktree: mid.wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  await mid.m.spawn({ substrate: 'claude-code', worktree: mid.wt(2), prompt: 'wait', worker_id: 'w2' });
  const a = logged(mid.m);
  const o1 = await composeOver(a.mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(o1.previous_holder.how, 'stopped');
  assert.ok(await mid.m._waitExit('w1', 20000));
  assert.equal(a.log.filter((e) => e.call === 'message' && e.to === 'w1').length, 0, 'no message to a process with no interrupt channel');
  mid.release();

  const idle = setup(t, 'run-sd-codex-idle', { FAKE_CODEX_TURN_MS: '100' });
  await idle.m.spawn({ substrate: 'codex', worktree: idle.wt(1), prompt: 'build it', worker_id: 'w1', task_id: 't1' });
  await idle.m.spawn({ substrate: 'claude-code', worktree: idle.wt(2), prompt: 'wait', worker_id: 'w2' });
  await idle.m.wait({ worker_ids: ['w1'], timeout_ms: 20000 });
  assert.ok(await idle.m._waitExit('w1', 20000));
  await idle.m._worker('w1').queue;
  const b = logged(idle.m);
  const o2 = await composeOver(b.mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(o2.previous_holder.how, 'not_running');
  assert.equal(o2.previous_holder.recorded, true);
  assert.equal(b.log.filter((e) => e.to === 'w1').length, 0, 'no resume process is started just to carry a notice');
  CORES.get(idle.m).leases.set('t1', { id: 'L2', task_id: 't1', holder: 'w2', holder_role: 'worker', released_at: null }); // the moved lease, as the real core holds it
  await idle.m.message({ worker_id: 'w1', text: 'any news?' }); // its next turn
  await until(() => /no longer yours/.test(fs.existsSync(idle.codexIn) ? fs.readFileSync(idle.codexIn, 'utf8') : ''));
});

test('a paused old holder stays paused, and the new holder is still sent the task', async () => {
  const sent = [];
  const mgr = withSD({ _worker: () => stubWorker(), message: async (a) => { if (a.worker_id === 'w1') { const e = new Error('worker w1 is paused'); e.code = 'E_PAUSED'; throw e; } sent.push(a); return { channel: 'stdin' }; }, stop: async () => { throw new Error('a pause is never stopped here'); } });
  const out = await composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(out.previous_holder.how, 'paused');
  assert.equal(out.delivered.sent, true);
  assert.equal(sent.length, 1);
});

test('the new holder\'s message names the paths the old holder left uncommitted, as a fact, and leaves them in place', async (t) => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-standdown-git-'));
  t.after(() => { try { fs.rmSync(tree, { recursive: true, force: true }); } catch { /* tmp */ } });
  const git = (...a) => execFileSync('git', a, { cwd: tree, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'n');
  fs.writeFileSync(path.join(tree, 'kept.txt'), 'one'); git('add', '.'); git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(tree, 'kept.txt'), 'two'); fs.writeFileSync(path.join(tree, 'new.txt'), 'x');
  const sent = [];
  const mgr = withSD({ _worker: () => stubWorker(), message: async (a) => { sent.push(a); return { channel: 'stdin' }; }, stop: async () => ({}) });
  const out = await composeOver(mgr, { worktree: { path: fwd(tree), branch: 'belay/t1' } }).assign({ task_id: 't1', worker_id: 'w2' });
  assert.equal(out.previous_holder.how, 'told');
  const task = sent.find((s) => s.worker_id === 'w2').text;
  assert.match(task, /already has uncommitted changes: .*kept\.txt.*new\.txt.* \(2 paths\)\. They were left in place\./);
  assert.doesNotMatch(task, /previous holder/, 'paths are a fact about the tree, not credited to a holder');
  assert.ok(task.indexOf('uncommitted changes') < task.indexOf('Task: do it'));
  assert.equal(fs.readFileSync(path.join(tree, 'kept.txt'), 'utf8'), 'two', 'the old holder\'s edit is untouched');
  assert.ok(fs.existsSync(path.join(tree, 'new.txt')));
  assert.equal(SD.leftoverLine('/x', []), '', 'a clean tree says nothing');
});

test('a task assigned to the worker that already holds it, or whose lease was released, stands nobody down', async () => {
  assert.equal(SD.supersededWorker({ holder: 'w1', holder_role: 'worker', released_at: null }, 'w1'), null);
  assert.equal(SD.supersededWorker({ holder: 'w1', holder_role: 'worker', released_at: 5 }, 'w2'), null);
  assert.equal(SD.supersededWorker({ holder: 'op', holder_role: 'operator', released_at: null }, 'w2'), null);
  assert.equal(SD.supersededWorker(null, 'w2'), null);
  assert.equal(SD.supersededWorker({ holder: 'w1', holder_role: 'worker', released_at: null }, 'w2'), 'w1');
});

test('stopping a background task that has already left the substrate\'s own list does not wait out the bound', async () => {
  const BG = require('../../src/run/background.cjs');
  const w = { bgTasks: new Map([['x', { task_id: 'x', description: null, status: 'running', started_at: 1 }]]), bgTaskWaiters: new Map(), controlWaiters: new Map(), child: { stdin: { destroyed: false, writableEnded: false, write() { /* the request */ } } } };
  const t0 = Date.now();
  const p = BG.stopTasks(w, { boundMs: 20000 });
  const [reqId, resolve] = [...w.controlWaiters][0];
  assert.ok(reqId.startsWith('belay-stop-task-'));
  w.bgTasks.delete('x'); // the substrate's background_tasks_changed dropped it
  resolve({ subtype: 'success' });
  const r = await p;
  assert.ok(Date.now() - t0 < 3000, `waited ${Date.now() - t0} ms for a task that was gone`);
  assert.equal(r[0].response_subtype, 'success');
});

test('a background task that is gone from the substrate list counts as ended: the stand-down does not stop the worker for it', async () => {
  const BG = require('../../src/run/background.cjs');
  const real = BG.stopTasks;
  BG.stopTasks = async () => [{ task_id: 'b1', description: 'sleep', sent: true, status_after: 'gone' }]; // dropped from the list with no terminal status seen
  let stops = 0;
  try {
    const mgr = withSD({ _worker: () => stubWorker(), message: async () => ({ channel: 'stdin', interrupt: { applied: true } }), stop: async () => { stops += 1; return {}; } });
    const out = await composeOver(mgr).assign({ task_id: 't1', worker_id: 'w2' });
    assert.equal(out.previous_holder.how, 'interrupted', JSON.stringify(out.previous_holder));
    assert.equal(out.previous_holder.background_tasks_stopped, 2);
    assert.equal(stops, 0, 'a worker whose task is gone is not stopped');
    assert.equal(out.delivered.sent, true);
  } finally { BG.stopTasks = real; }
});

test('a stand-down of a worker whose lease the store still shows as its own does nothing (the check is the store, not the caller)', async () => {
  let told = 0;
  const mgr = { _worker: () => stubWorker(), message: async () => { told += 1; return {}; }, stop: async () => ({}) };
  const holds = { ...createFakeCore() };
  holds.task = { ...holds.task, get: async ({ task_id }) => ({ id: task_id, state: 'assigned', lease: { id: 'L1', holder: 'w1', holder_role: 'worker', released_at: null } }) };
  const sd = await SD.standDown(mgr, { core: holds }, { worker_id: 'w1', task_id: 't1', kind: 'reassigned', to: 'w2' });
  assert.equal(sd.how, 'holds');
  assert.equal(told, 0);
  const unreadable = { ...createFakeCore() };
  unreadable.task = { ...unreadable.task, get: async () => { throw new Error('store down'); } };
  const sd2 = await SD.standDown(mgr, { core: unreadable }, { worker_id: 'w1', task_id: 't1', kind: 'reassigned', to: 'w2' });
  assert.equal(sd2.how, 'failed', 'a task that cannot be read is not taken to have moved');
  assert.equal(told, 0);
});
