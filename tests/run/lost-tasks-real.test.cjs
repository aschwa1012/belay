'use strict';
require('../helpers/tmp.cjs');
// lost-tasks-real.test.cjs — the lost-tasks note on the REAL core and run manager (the fake executables): a task cancelled, or given away and then
// cancelled, while its worker was parked; the replace branch; an unreadable task; a mid-turn resume of a worker that still holds another task; and the
// judgement of one task as a pure function. The fake-core cases are in lost-tasks.test.cjs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const LT = require('../../src/run/lost-tasks.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const RUN = 'lost-real-run';

async function rig(t, env = {}) {
  const dir = sandbox();
  const recv = fwd(path.join(dir, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1', ...env };
  Object.assign(process.env, vars);
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
  await core.run.attach({ adapter_pid: process.pid });
  const h = core.harness();
  const lists = []; // every task.list the manager makes, to pin that the store read is used
  const failing = new Set(); // task ids whose task.get throws
  const view = { ...h, task: new Proxy(h.task, { get: (o, k) => (k === 'get' || k === 'list' ? async (a) => { if (k === 'list') lists.push(a); if (failing.size && (k === 'list' || failing.has(a.task_id))) { const e = new Error('store busy'); e.code = 'E_BUSY'; throw e; } return o[k](a); } : o[k]) }) };
  const m = createRunManager({ core: view, dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  t.after(async () => {
    try { await m.shutdown(); } catch { /* */ }
    try { await core.shutdownOwner(); } catch { /* */ }
    await core.close(); cleanup(dir);
    for (const k of Object.keys(vars)) delete process.env[k];
  });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const spawn = (id, task_id, prompt = 'go') => m.spawn({ substrate: 'claude-code', worktree: fwd(wt), prompt, worker_id: id, ...(task_id ? { task_id } : {}) });
  const task = (spec, f) => core.task.create({ spec, files_owned: [f] });
  const resumeText = async (id, by = 'orchestrator:1') => { const n = received().length; await m.resume({ worker_id: id, by }); return (await until(() => received().length > n && received()[received().length - 1])).text; };
  return { lists, core, m, spawn, task, received, failing, resumeText };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
}

test('a task cancelled while its worker was parked: the resume names it cancelled, does not say to continue it, and shows no lease', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.m._waitTurn('w1', 20000);
  const lease = (await r.core.task.get({ task_id: T.id })).lease.id;
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  await r.core.task.cancel({ task_id: T.id, reason: 'not needed' });
  const text = await r.resumeText('w1');
  assert.match(text, new RegExp(`Task ${T.id} \\(cancelled: not needed\\) is no longer yours`));
  assert.doesNotMatch(text, /continue your task|state=cancelled|state=assigned/i);
  assert.ok(!text.includes(lease), 'not even its own released lease is shown');
  assert.equal(r.m._worker('w1').taskId, null);
});

test('a task given to another worker and then cancelled: named as cancelled and given, the other worker\'s lease id is never shown', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w1', 20000);
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  const given = await r.core.task.assign({ task_id: T.id, worker_id: 'w2' });
  await r.core.task.cancel({ task_id: T.id });
  const text = await r.resumeText('w1');
  assert.match(text, new RegExp(`Task ${T.id} \\(cancelled; it had been given to w2\\) is no longer yours`));
  assert.doesNotMatch(text, /continue your task|state=/i);
  assert.ok(!text.includes(given.new_lease.id), "w2's lease id is not shown");
});

test('the replace branch of a worker that lost its task: no resume document or resume line of the lost task, no other worker\'s lease', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.m._waitTurn('w1', 20000);
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  const w1 = r.m._worker('w1');
  w1.sessionId = null; // the seam to the replace branch (a failed --resume falls back to it)
  const given = await r.core.task.assign({ task_id: T.id, worker_id: 'w2' });
  const text = await r.resumeText('w1');
  assert.match(text, /fresh session replacing an interrupted one; you hold no task\./);
  assert.match(text, new RegExp(`Task ${T.id} \\(its lease is now held by w2\\) is no longer yours`));
  assert.doesNotMatch(text, /resume\.md|then continue|state=/i);
  assert.ok(!text.includes(given.new_lease.id));
  assert.equal(fs.existsSync(path.join(w1.dir, 'resume.md')), false, 'no resume.md of the lost task was written');
});

test('an unreadable task is said to be unreadable: never "you hold no task", never silence about it', async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.core.task.assign({ task_id: U.id, worker_id: 'w1' });
  r.m.retask({ worker_id: 'w1', task_id: U.id, spec: 'do U' });
  await r.m._waitTurn('w1', 20000);
  await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  await r.core.task.assign({ task_id: T.id, worker_id: 'w2' });
  r.failing.add(U.id);
  const text = await r.resumeText('w1');
  assert.match(text, new RegExp(`Task ${T.id} \\(its lease is now held by w2\\) is no longer yours`));
  assert.match(text, new RegExp(`belay could not read the lease of ${U.id}`));
  assert.doesNotMatch(text, /You hold no task now/);
  assert.match(text, /Please continue your task/, 'U was confirmed by heldTask and ensureHold in the same call: the record keeps it, so it is the task to continue');
});

test('an unreadable lost task is still named when the caller recorded the fact (add with a reason)', async () => {
  const lease = (holder) => ({ holder, holder_role: 'worker', released_at: null });
  const w = { id: 'w1', taskId: 'T' };
  const bad = { task: { get: async () => { throw new Error('busy'); } } };
  LT.add(w, 'T', { why: 'given to w2' });
  const c = await LT.apply(w, bad);
  assert.deepEqual(c.unknown, []);
  assert.match(w.lostNote, /Task T \(given to w2\) is no longer yours/);
  LT.stated(w); await LT.apply(w, bad); // stated once: the entry is dropped, and the unreadable task is now said to be unreadable
  assert.match(w.lostNote, /could not read the lease of T/);
  assert.equal(lease('x').holder, 'x');
});

test('a mid-turn resume of a worker that lost one task and holds another is not asked to re-run the cut call', async (t) => {
  const r = await rig(t, { FAKE_ANSWER_DELAY_MS: '8000' });
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id);
  await r.spawn('w2', null, 'wait');
  await r.core.task.assign({ task_id: U.id, worker_id: 'w1' });
  r.m.retask({ worker_id: 'w1', task_id: U.id, spec: 'do U' });
  const p = await r.m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  assert.equal(p.interrupted, true);
  await r.core.task.assign({ task_id: T.id, worker_id: 'w2' });
  const text = await r.resumeText('w1');
  assert.match(text, /^I paused you a moment ago; that pause is what rejected your last tool call/);
  assert.doesNotMatch(text, /re-running that call/i, 'the cut call may have been on the lost task');
  assert.match(text, /Please continue your task/, 'the task it still holds is to be continued');
  assert.match(text, new RegExp(`You still hold ${U.id}`));
});

test('judge: what is true of one task for one worker (the shapes the real core returns: lease while live, last_lease once released)', () => {
  const w = { id: 'w1' };
  const live = (holder, role = 'worker') => ({ id: 'L-' + holder, holder, holder_role: role, released_at: null });
  const last = (holder, role = 'worker') => ({ id: 'L-' + holder, holder, holder_role: role, released_at: 5 });
  const why = (t) => { const j = LT.judge(w, { id: 'T', ...t }); return j.kind === 'lost' ? j.why : j.kind; };
  assert.equal(why({ state: 'assigned', lease: live('w1') }), 'held');
  assert.equal(why({ state: 'assigned', lease: live('w2') }), 'its lease is now held by w2');
  assert.equal(why({ state: 'done', lease: null, last_lease: last('w2') }), 'it was given to w2 and is since done');
  assert.equal(why({ state: 'released', lease: null, last_lease: last('w2') }), 'it was given to w2 and is since released');
  assert.equal(why({ state: 'cancelled', lease: null, last_lease: last('w1') }), 'cancelled');
  assert.equal(why({ state: 'cancelled', results: { cancelled: { reason: 'dup' } }, lease: null, last_lease: last('w2') }), 'cancelled: dup; it had been given to w2');
  assert.equal(why({ state: 'assigned', lease: live('op', 'operator') }), 'its lease is now held by operator op');
  assert.equal(why({ state: 'assigned', lease: live('operator', 'operator') }), 'its lease is now held by the operator');
  assert.equal(why({ state: 'done', lease: null, last_lease: last('w1') }), 'none', 'what it handed back itself is not named');
  assert.equal(why({ state: 'open', lease: null }), 'none');
});

test('a pause answer never reports on a task the worker lost earlier; the resume answer does', async () => {
  const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');
  const w = { id: 'w1', substrate: 'claude-code', state: 'paused', taskId: null, lostTasks: [{ task_id: 'T', why: 'x' }], paused: { by: 'orchestrator:1' } };
  const m = {
    _worker: () => w,
    pause: async () => ({ paused: true, already: false, row: { state: 'paused' }, paused_by: 'orchestrator:4242', paused_at: 1, session_id: 's', interrupt: { sent: true, response_subtype: 'success' }, interrupted: false, exit: { graceful: true } }),
    resume: async () => ({ resumed: true, branch: 'resume', worker: { state: 'running' } }),
  };
  const tools = createPauseTools({ manager: async () => m, caller: { role: 'orchestrator', pid: 4242 }, callCore: async (d) => { if (d === 'task.get') return { id: 'T', lease: { holder: 'w2', id: 'L2', released_at: null } }; if (d === 'run.get') return { run: { id: 'r', paused_at: null, ended_at: null } }; if (d === 'worker.get') return { state: 'paused', paused_by: 'orchestrator:4242' }; throw new Error(d); } });
  const p = await tools.pause({ worker_id: 'w1' });
  assert.equal(p.task, undefined, 'a later pause says nothing of a task the worker no longer holds');
  const r = await tools.resume({ worker_id: 'w1' });
  assert.equal(r.task && r.task.id, 'T');
});
