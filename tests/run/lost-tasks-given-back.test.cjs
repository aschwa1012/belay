'use strict';
require('../helpers/tmp.cjs');
// lost-tasks-given-back.test.cjs — the lost-tasks note on the REAL core where the task view shows no lease (a lease handed back reads `lease: null`):
// a task given to another worker and handed back before the old holder resumes; a failed read of the worker's own task; a task named once, not at every
// later relaunch; a lease granted outside the adapter; an adopted worker; and a relaunch whose start fails (the loss is kept for the next one).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const LT = require('../../src/run/lost-tasks.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const RUN = 'lost-given-back-run';
const HANG_GUARD_MS = 240000; // longer than the runner's 60 s: the tests that pause and resume have taken over a minute on a loaded machine
const HANDBACK = { branch: 'b', head: 'h', tests: 'none', findings: [] };

async function rig(t) {
  const dir = sandbox();
  const recv = fwd(path.join(dir, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1' };
  Object.assign(process.env, vars);
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const wcores = [];
  const asWorker = async (id) => { const c = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id, run_id: RUN }), embed: false }); wcores.push(c); return c; };
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
  await core.run.attach({ adapter_pid: process.pid });
  const h = core.harness();
  const lists = []; // every task.list the manager makes, to pin that the store read is used
  const failing = new Set(); // task ids whose task.get throws
  const view = { ...h, task: new Proxy(h.task, { get: (o, k) => (k === 'get' || k === 'list' ? async (a) => { if (k === 'list') lists.push(a); if (failing.size && (k === 'list' || failing.has(a.task_id))) { const e = new Error('store busy'); e.code = 'E_BUSY'; throw e; } return o[k](a); } : o[k]) }) };
  const m = createRunManager({ core: view, dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  const compose = createCompose({ callCore: async (dotted, a) => { const [ns, fn] = dotted.split('.'); return core[ns][fn](a); }, manager: () => m, dataDir: dir, runId: RUN });
  // The runner does not cancel a test body that outlives its timeout: the after-hook runs while the body is still inside a pause, and the body
  // would then resume a worker on a manager that is shutting down. Nothing is left to stop that child, and its open pipes keep this process alive
  // until an outer bound kills it. So once teardown begins, the calls that start a process refuse, and any child still alive is ended by its handle.
  let closed = false;
  const started = new Set();
  for (const k of ['spawn', 'resume', 'restart', 'message']) {
    const f = m[k];
    m[k] = (a) => {
      if (closed) return Promise.reject(new Error(`${k} after the test's teardown began`));
      if (k === 'spawn' && a && a.worker_id) started.add(a.worker_id);
      return f(a);
    };
  }
  t.after(async () => {
    closed = true;
    try { await m.shutdown(); } catch { /* */ }
    for (const id of started) { try { await m._killSurvivor(id); } catch { /* */ } }
    for (const c of wcores) { try { await c.close(); } catch { /* */ } }
    try { await core.shutdownOwner(); } catch { /* */ }
    await core.close(); cleanup(dir);
    for (const k of Object.keys(vars)) delete process.env[k];
  });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const spawn = async (id, task_id, prompt = 'go') => { await m.spawn({ substrate: 'claude-code', worktree: fwd(wt), prompt, worker_id: id, ...(task_id ? { task_id } : {}) }); await m._waitTurn(id, 20000); };
  const task = (spec, f) => core.task.create({ spec, files_owned: [f] });
  const give = (task_id, worker_id) => compose.assign({ task_id, worker_id, deliver: false });
  const handBack = async (task_id, id) => { const c = await asWorker(id); await c.lease.release({ lease_id: (await core.task.get({ task_id })).lease.id, result: HANDBACK }); };
  const pause = (id) => m.pause({ worker_id: id, by: 'orchestrator:1' });
  const resumeText = async (id) => { const n = received().length; await m.resume({ worker_id: id, by: 'orchestrator:1' }); return (await until(() => received().length > n && received()[received().length - 1])).text; };
  return { lists, core, m, spawn, task, give, handBack, pause, resumeText, failing, received };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
}

test('a task given to another worker and handed back by it before the old holder resumes: named, no continue, no lease id, record drops it', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  const own = (await r.core.task.get({ task_id: T.id })).lease.id;
  await r.pause('w1');
  const given = await r.give(T.id, 'w2');
  await r.handBack(T.id, 'w2');
  assert.equal((await r.core.task.get({ task_id: T.id })).lease, null, 'the real core shows no lease once it is released');
  const text = await r.resumeText('w1');
  assert.match(text, new RegExp(`Task ${T.id} \\(it was given to w2 and is since released\\) is no longer yours`));
  assert.doesNotMatch(text, /continue your task|state=/i);
  assert.ok(!text.includes(given.new_lease.id), "w2's lease id is not shown");
  assert.ok(!text.includes(own), 'not even its own released lease is shown');
  assert.equal(r.m._worker('w1').taskId, null);
});

test('a task the worker handed back itself is not named (it is not a loss), and a task regranted to it is held', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.give(U.id, 'w1'); await r.give(U.id, 'w2'); await r.give(U.id, 'w1'); // U: w1, w2, then w1 again with a new lease
  await r.handBack(T.id, 'w1');
  await r.pause('w1');
  const text = await r.resumeText('w1');
  assert.doesNotMatch(text, /no longer yours|could not read/);
  assert.match(text, /Please continue your task/);
});

test('a failed read of the worker\'s own task: the replace branch does not say "you hold no task", and the resume keeps the record', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.pause('w1');
  r.failing.add(T.id);
  const w1 = r.m._worker('w1');
  const text = await r.resumeText('w1');
  assert.match(text, new RegExp(`belay could not read the lease of ${T.id}`));
  assert.doesNotMatch(text, /you hold no task|You hold no task now/i);
  assert.equal(w1.taskId, T.id, 'heldTask and ensureHold had just confirmed it is the worker\'s: the record keeps it');
  await r.pause('w1');
  w1.sessionId = null; // the seam to the replace branch
  const replaced = await r.resumeText('w1');
  assert.doesNotMatch(replaced, /you hold no task/i);
  assert.match(replaced, new RegExp(`belay could not read the lease of ${T.id}`));
  assert.equal(w1.taskId, T.id);
});

test('a loss is stated once: the next relaunch does not name it, and a worker that holds another task is told to continue it', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.give(U.id, 'w1');
  await r.pause('w1');
  await r.give(T.id, 'w2'); await r.handBack(T.id, 'w2');
  const first = await r.resumeText('w1');
  assert.match(first, new RegExp(`Task ${T.id} \\(it was given to w2 and is since released\\) is no longer yours`));
  assert.match(first, /Please continue your task/, 'the task it still holds is to be continued');
  assert.match(first, new RegExp(`You still hold ${U.id}`));
  await r.pause('w1');
  const second = await r.resumeText('w1');
  assert.ok(!second.includes(T.id), 'T is not named again');
  assert.doesNotMatch(second, /no longer yours/);
  assert.match(second, /Please continue your task/);
});

test('an operator re-grant then the worker\'s own hand-back is NOT a loss (the grant never passed through this adapter)', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id);
  await r.core.task.assign({ task_id: T.id, worker_id: 'w1' }); // as `belay task assign` does: straight to the core, no manager
  await r.pause('w1');
  await r.handBack(T.id, 'w1');
  const v = await r.core.task.get({ task_id: T.id });
  assert.equal(v.lease, null);
  assert.equal(v.last_lease.holder, 'w1');
  const text = await r.resumeText('w1');
  assert.doesNotMatch(text, /no longer yours|You hold no task/);
});

test('an adopted worker (a record with no history, a second adapter) is told of a loss by construction', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.give(U.id, 'w1');
  await r.give(T.id, 'w2'); await r.handBack(T.id, 'w2');
  const adopted = { id: 'w1', taskId: U.id }; // what adoption leaves: the row's task only, no worked set, no lease ids
  const c = await LT.compare(adopted, r.core.harness());
  assert.deepEqual(c.lost.map((x) => x.task_id), [T.id]);
  assert.match(c.lost[0].why, /given to w2 and is since released/);
  assert.deepEqual(c.held, [U.id]);
});

test('a relaunch whose start fails keeps the loss: the next restart (resume branch) still names it', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.pause('w1');
  await r.give(T.id, 'w2');
  process.env.FAKE_FAIL_RESUME = '1';
  await assert.rejects(r.m.resume({ worker_id: 'w1', by: 'orchestrator:1' }));
  delete process.env.FAKE_FAIL_RESUME;
  const n = r.received().length;
  await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 });
  const text = (await until(() => r.received().length > n && r.received()[r.received().length - 1])).text;
  assert.match(text, new RegExp(`Task ${T.id} \\(its lease is now held by w2\\) is no longer yours`));
  assert.doesNotMatch(text, /Continue from where you left off/);
});

test('a relaunch whose start fails keeps the loss: the restart that falls back to the replace branch names it', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.pause('w1');
  await r.give(T.id, 'w2');
  process.env.FAKE_FAIL_RESUME = '1';
  await assert.rejects(r.m.resume({ worker_id: 'w1', by: 'orchestrator:1' }));
  const n = r.received().length;
  try { await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 }); } finally { delete process.env.FAKE_FAIL_RESUME; }
  const text = (await until(() => r.received().length > n && r.received()[r.received().length - 1])).text;
  assert.match(text, /fresh session replacing an interrupted one/);
  assert.match(text, new RegExp(`Task ${T.id} \\(its lease is now held by w2\\) is no longer yours`));
  assert.doesNotMatch(text, /then continue/);
});

test('the store read is what finds a loss: a task no hint names is still told, and the manager made the leased_to read', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js'); const U = await r.task('do U', 'b.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.give(U.id, 'w1');
  await r.pause('w1');
  await r.give(T.id, 'w2'); await r.handBack(T.id, 'w2');
  const w1 = r.m._worker('w1');
  w1.taskId = U.id; w1.worked = new Set([U.id]); // nothing in the adapter's memory names T
  r.lists.length = 0;
  const text = await r.resumeText('w1');
  assert.ok(r.lists.some((a) => a && a.leased_to === 'w1'), 'the manager read task.list { leased_to }');
  assert.match(text, new RegExp(`Task ${T.id} \\(it was given to w2 and is since released\\) is no longer yours`));
  assert.match(text, new RegExp(`You still hold ${U.id}`));
});

test('a worker that was told of a loss and holds nothing is not told to continue a task on a later plain resume', { timeout: HANG_GUARD_MS }, async (t) => {
  const r = await rig(t);
  const T = await r.task('do T', 'a.js');
  await r.spawn('w1', T.id); await r.spawn('w2', null, 'wait');
  await r.pause('w1');
  await r.give(T.id, 'w2');
  const first = await r.resumeText('w1');
  assert.match(first, /no longer yours/);
  assert.equal(r.m._worker('w1').taskId, null);
  await r.pause('w1');
  const second = await r.resumeText('w1');
  assert.doesNotMatch(second, /continue your task|Continue from where/i);
  assert.doesNotMatch(second, /no longer yours/, 'and the loss is not told again');
});

test('stated marks only what the launch carried, not a set a later apply put in its place', () => {
  const w = { id: 'w1', lostPending: [{ task_id: 'A', key: 'A|1' }] };
  const carried = w.lostPending;
  w.lostPending = [{ task_id: 'A', key: 'A|1' }, { task_id: 'B', key: 'B|1' }]; // a second message applied again before the first turn was ready
  LT.stated(w, carried);
  assert.deepEqual([...w.lostSaid], ['A|1'], 'B was carried by no text');
  assert.equal(w.lostPending.length, 2, 'and the newer pending set is left for its own launch');
});
