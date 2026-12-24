'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// shutdown-refuses-starts.test.cjs - a run manager whose shutdown has begun starts no worker process. Each test drives a real RunManager over
// a real core and the fake Claude Code executable, with two ordinary concurrent callers and no timing: a seam holds the late call at the exact
// point named, shutdown carries on, and the late call is then made or released. Asserted every time: no child of the manager is alive when
// shutdown returns, the late call was refused E_SHUTDOWN, a parked worker is still parked, and shutdown's report is true.
// The last test is the safety net: a child that survives the stop loop is ended by its live handle and named in the result.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PR = require('../../src/run/process.cjs');
const NR = require('../../src/run/note-review.cjs');
const MP = require('../../src/run/memory-preface.cjs');
const LC = require('../../src/run/lifecycle.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json');
const live = (c) => !!c && c.exitCode === null && c.signalCode === null;
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const outcome = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, code: e && e.code, message: e && e.message }));
// Resolves when `cond` holds, polled on the event loop's own turn; the cap is only a bound on a test that would otherwise hang.
async function until(cond, what, capMs = 20000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > capMs) throw new Error(`gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
// Resolves when the outcome `p` settles or `cond` holds, whichever is first.
async function untilOr(p, cond, what) {
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await until(() => settled || cond(), what);
}

// One manager over a real core. `stall.get` (an armed deferred) holds the next worker.get of worker w1 until it is released.
async function rig(tcx, tag, ids = ['w1', 'w2'], { noBind = false } = {}) { // noBind: a core with no bind verbs, so the launch takes the unbound branch of the launch check
  const dir = sandbox();
  const runId = `run-${tag}`;
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: runId }), embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  const h = core.harness();
  const stall = { armed: null, hit: deferred() };
  const view = { ...h, worker: new Proxy(h.worker, { get: (o, k) => (k === 'get' ? async (a) => { if (stall.armed && a && a.worker_id === 'w1') { const d = stall.armed; stall.armed = null; stall.hit.resolve(); await d.promise; } return o.get(a); } : o[k]) }) };
  if (noBind) view.bindOpen = undefined;
  const agentDefaults = noBind ? { types: {}, path: null, surface: 'locked' } : null; // that test stalls the copy of the instructions, which a pass coder is not given
  const m = createRunManager({ core: view, dataDir: dir, runId, agentDefaults, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
  const spawn = async (id) => { await m.spawn({ substrate: 'claude-code', worktree: fwd(wt), prompt: 'go', worker_id: id }); await m._waitTurn(id, 20000); };
  for (const id of ids) await spawn(id);
  const lateSpawn = (id) => outcome(m.spawn({ substrate: 'claude-code', worktree: fwd(wt), prompt: 'go', worker_id: id }));
  const everyone = () => ['w1', 'w2', 'w3'].map((id) => m._worker(id)).filter(Boolean);
  const liveChildren = () => everyone().filter((w) => live(w.child)).map((w) => w.id);
  tcx.after(async () => {
    for (const w of everyone()) if (live(w.child)) await m._killSurvivor(w.id).catch(() => {}); // a failing run must not leave a process behind
    await m.shutdown().catch(() => {});
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    try { await core.close(); } catch { /* best effort */ }
    cleanup(dir);
  });
  return { m, core, stall, wt, lateSpawn, liveChildren, everyone };
}

test('a resume already in its slot when shutdown begins is refused at its launch and the worker is left parked', { timeout: 120000 }, async (tcx) => {
  const { m, stall, liveChildren } = await rig(tcx, 'inflight');
  await m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  assert.strictEqual(m._worker('w1').state, 'paused');
  const release = deferred();
  stall.armed = release; // the resume's own row read holds its slot before any launch
  const late = outcome(m.resume({ worker_id: 'w1', by: 'orchestrator:1' }));
  await stall.hit.promise;
  assert.strictEqual(m._worker('w1').op && m._worker('w1').op.name, 'resume', 'the resume is in its slot');
  const done = m.shutdown(); // begun synchronously
  release.resolve();
  const res = await done;
  const liveAtReturn = liveChildren(); // read the moment shutdown returns, before the late call is awaited
  const l = await late;
  assert.deepStrictEqual(liveAtReturn, [], 'no child is alive when shutdown returns');
  assert.strictEqual(l.ok, false, 'the late resume was refused');
  assert.strictEqual(l.code, 'E_SHUTDOWN', l.message);
  assert.deepStrictEqual(res.left_parked, ['w1'], 'w1 is reported parked, and it is');
  assert.strictEqual(m._worker('w1').state, 'paused');
  assert.strictEqual(m._worker('w1').child, null);
  assert.deepStrictEqual(res.stopped, ['w2']);
  assert.ok(!('swept' in res), 'a healthy shutdown reports no sweep');
});

// Part (b): the stop path reads the operation in flight before the state. The resume is held in its slot, and its release is a bound
// (the seam makes the call slow; it is not waited for), so with the old order shutdown, which finds the worker "parked", goes on past
// its stop loop while the resume is still in flight. With the new order shutdown waits for the resume, so it has settled by then.
test('shutdown waits out a resume in flight before it reports the worker: the resume has settled by the time the stop loop is past', { timeout: 120000 }, async (tcx) => {
  const { m, stall, liveChildren } = await rig(tcx, 'wait-out');
  await m.pause({ worker_id: 'w1', by: 'orchestrator:1' });
  const release = deferred();
  stall.armed = release;
  let settled = false;
  const late = outcome(m.resume({ worker_id: 'w1', by: 'orchestrator:1' })).then((o) => { settled = true; return o; });
  await stall.hit.promise;
  let settledPastLoop = null;
  const o = NR.drainVerdicts; let n = 0; // its second call is the first thing shutdown does after its stop loop
  NR.drainVerdicts = async (...a) => { n += 1; if (n === 2) { settledPastLoop = settled; release.resolve(); } return o(...a); };
  tcx.after(() => { NR.drainVerdicts = o; });
  const timer = setTimeout(() => release.resolve(), 1500); // the bound on the slow call, as a stalled read ends
  tcx.after(() => clearTimeout(timer));
  const res = await m.shutdown();
  const liveAtReturn = liveChildren();
  const l = await late;
  assert.strictEqual(settledPastLoop, true, 'the resume in flight had settled before shutdown went past its stop loop');
  assert.deepStrictEqual(liveAtReturn, []);
  assert.strictEqual(l.code, 'E_SHUTDOWN', l.message);
  assert.deepStrictEqual(res.left_parked, ['w1'], 'a refused resume leaves the worker parked, and it is reported so');
  assert.strictEqual(m._worker('w1').state, 'paused');
});

test('a spawn whose entry check passed before shutdown began is refused at its launch, on a core with no bind verbs', { timeout: 120000 }, async (tcx) => {
  const { m, core, lateSpawn, liveChildren } = await rig(tcx, 'nobind', ['w1', 'w2'], { noBind: true });
  const TI = require('../../src/run/trusted-instructions.cjs');
  const hit = deferred(); const release = deferred();
  const o = TI.snapshotFor; // awaited by spawn after its entry check and before its launch
  TI.snapshotFor = async (...a) => { TI.snapshotFor = o; hit.resolve(); await release.promise; return o(...a); };
  tcx.after(() => { TI.snapshotFor = o; });
  const late = lateSpawn('w3');
  await hit.promise;
  assert.ok(m._worker('w3'), 'the spawn is past its entry check');
  const done = m.shutdown();
  release.resolve();
  const res = await done;
  const liveAtReturn = liveChildren();
  const l = await late;
  assert.deepStrictEqual(liveAtReturn, [], 'no child is alive when shutdown returns');
  assert.strictEqual(l.ok, false);
  assert.strictEqual(l.code, 'E_SHUTDOWN', l.message);
  assert.match(l.message, /launch of worker w3/, 'refused at the launch check, not at the entry');
  assert.ok(!('swept' in res));
  const row = await core.worker.get({ worker_id: 'w3' }).then((r) => r, (e) => ({ error: e.code }));
  assert.ok(row.error || row.state !== 'running', `w3 has no running row (${JSON.stringify(row.state || row.error)})`);
});

test('a restart fired while shutdown stops another worker is refused and the stopped worker stays stopped', { timeout: 120000 }, async (tcx) => {
  const { m, liveChildren } = await rig(tcx, 'restart');
  let late = null;
  let shuttingDown = false;
  const orig = PR.gracefulStop;
  PR.gracefulStop = async (child, ms) => {
    if (shuttingDown && child && child.spawnargs.includes('belay-w2') && !late) late = outcome(m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000 }));
    return orig(child, ms);
  };
  tcx.after(() => { PR.gracefulStop = orig; });
  const done = m.shutdown(); shuttingDown = true; // shutdown runs synchronously up to its first await: no stop has started yet
  await until(() => late, 'the restart to be fired');
  await untilOr(late, () => live(m._worker('w1').child), 'a relaunch of w1'); // on a manager that does not refuse it, the relaunch comes up
  const res = await done;
  const liveAtReturn = liveChildren(); // read the moment shutdown returns, before the late call is awaited
  const l = await late;
  assert.deepStrictEqual(liveAtReturn, [], 'no child is alive when shutdown returns');
  assert.strictEqual(l.ok, false, 'the late restart was refused');
  assert.strictEqual(l.code, 'E_SHUTDOWN', l.message);
  assert.strictEqual(m._worker('w1').state, 'stopped');
  assert.deepStrictEqual(res.stopped.slice().sort(), ['w1', 'w2']);
  assert.ok(!('swept' in res));
});

for (const [name, patch] of [
  ['after the stop loop, before the run is marked closed', (fire) => { const o = NR.drainVerdicts; let n = 0; NR.drainVerdicts = async (...a) => { n += 1; if (n === 2) await fire(); return o(...a); }; return () => { NR.drainVerdicts = o; }; }],
  ['after the run is marked closed', (fire) => { const o = MP.runEnd; MP.runEnd = async (...a) => { await fire(); return o(...a); }; return () => { MP.runEnd = o; }; }],
]) {
  test(`a spawn fired ${name} is refused and leaves no worker process and no row`, { timeout: 120000 }, async (tcx) => {
    const { m, core, lateSpawn, liveChildren } = await rig(tcx, `spawn-${name.length}`);
    let late = null;
    const restore = patch(async () => {
      late = lateSpawn('w3');
      await untilOr(late, () => m._worker('w3') && live(m._worker('w3').child), 'a late worker to come up'); // a manager that does not refuse it starts it
    });
    tcx.after(restore);
    const res = await m.shutdown();
    const liveAtReturn = liveChildren();
    assert.ok(late, 'the seam fired the late spawn');
    const l = await late;
    assert.deepStrictEqual(liveAtReturn, [], 'no child is alive when shutdown returns');
    assert.strictEqual(l.ok, false, 'the late spawn was refused');
    assert.strictEqual(l.code, 'E_SHUTDOWN', l.message);
    assert.deepStrictEqual(res.stopped.slice().sort(), ['w1', 'w2']);
    assert.ok(!('swept' in res));
    assert.ok(!m._worker('w3') || !live(m._worker('w3').child));
    const row = await core.worker.get({ worker_id: 'w3' }).then((r) => r, (e) => ({ error: e.code }));
    assert.ok(row.error || row.state !== 'running', `w3 has no running row (${JSON.stringify(row.state || row.error)})`);
  });
}

test('the final sweep ends a child that survived the stop loop, by its live handle, and names it; a parked worker is not touched', { timeout: 120000 }, async (tcx) => {
  const { m } = await rig(tcx, 'sweep');
  await m.pause({ worker_id: 'w2', by: 'orchestrator:1' });
  const survivor = m._worker('w1');
  const pid = survivor.pid;
  assert.ok(live(survivor.child));
  // The seam: a stop that reports success and ends nothing, so the child outlives the stop loop and only the sweep can end it.
  const workers = new Map([['w1', survivor], ['w2', m._worker('w2')]]);
  const res = await LC.shutdown(workers, { stop: async () => ({}), core: {}, clearPoll: () => {} });
  assert.deepStrictEqual(res.left_parked, ['w2']);
  assert.deepStrictEqual(res.stopped, ['w1']);
  assert.ok(Array.isArray(res.swept) && res.swept.length === 1, 'the sweep is reported');
  assert.strictEqual(res.swept[0].worker_id, 'w1');
  assert.strictEqual(res.swept[0].pid, pid);
  assert.ok(!PR.pidAlive(pid), 'the surviving child is ended (its exact pid is gone)');
  await until(() => !live(survivor.child), 'the exit of the swept child to be observed');
  assert.strictEqual(m._worker('w2').child, null, 'the parked worker has no process and none was started');
  assert.strictEqual(m._worker('w2').state, 'paused');
});

test('a worker whose stop failed is killed once and named once: the sweep does not list it again', { timeout: 120000 }, async (tcx) => {
  const { m } = await rig(tcx, 'dedupe', ['w1']);
  const survivor = m._worker('w1');
  const res = await LC.shutdown(new Map([['w1', survivor]]), { stop: async () => { throw Object.assign(new Error('row write refused'), { code: 'E_X' }); }, core: {}, clearPoll: () => {} });
  assert.strictEqual(res.stop_failed.length, 1);
  assert.strictEqual(res.stop_failed[0].worker_id, 'w1');
  assert.ok(!('swept' in res), 'already reported under stop_failed');
});

test('a worker whose stop failed and whose first kill did not end it is ended by the sweep and reported', { timeout: 120000 }, async (tcx) => {
  const { m } = await rig(tcx, 'still-alive', ['w1']);
  const survivor = m._worker('w1');
  const pid = survivor.pid;
  // The seam: the first kill ends nothing and its wait reports the pid not gone (null), as a kill that did not take would.
  const kill = PR.killProcess; const wait = PR.waitPidGone; let n = 0;
  PR.killProcess = async (...a) => { n += 1; return n === 1 ? { tree: null } : kill(...a); };
  PR.waitPidGone = async (...a) => (n === 1 ? null : wait(...a));
  tcx.after(() => { PR.killProcess = kill; PR.waitPidGone = wait; });
  const res = await LC.shutdown(new Map([['w1', survivor]]), { stop: async () => { throw Object.assign(new Error('row write refused'), { code: 'E_X' }); }, core: {}, clearPoll: () => {} });
  assert.strictEqual(res.stop_failed.length, 1);
  assert.strictEqual(res.stop_failed[0].pid_gone_ms, null, 'the first kill did not end it');
  assert.ok(Array.isArray(res.swept) && res.swept.length === 1, 'the sweep ended it and says so');
  assert.strictEqual(res.swept[0].worker_id, 'w1');
  assert.strictEqual(res.swept[0].pid, pid);
  assert.ok(!PR.pidAlive(pid), 'its exact pid is gone');
  assert.match(require('../../src/run/close-line.cjs').closeLine({ ...res, worker_temp: null }), /swept_workers=\[w1\]/);
});

test('the adapter close line names the workers the sweep ended, under their own key', () => {
  const { closeLine } = require('../../src/run/close-line.cjs');
  const plain = closeLine({ stopped: ['w1'], ms: 5, worker_temp: null });
  assert.ok(!/swept_workers/.test(plain), plain);
  const line = closeLine({ stopped: ['w1'], swept: [{ worker_id: 'w3', pid: 4 }, { worker_id: 'w4', pid: 5 }], ms: 5, worker_temp: null });
  assert.match(line, /^shutdown stopped=1 \[w1\] swept_workers=\[w3, w4\] ms=5/);
});
