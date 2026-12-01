'use strict';
require('../helpers/tmp.cjs');
// restart-relaunch-refused.test.cjs — a restart stops the old process, then does pre-launch work. A refusal after the stop, with no process
// to follow, used to leave the worker's last row `stopped`: its lease held to the TTL, and no row a wake could see (and, once the call had
// answered `not ready yet`, nobody to tell). Now it ends in one `dead` row, leases released, `death_established_by` naming the refusal, and
// one death wake from the existing rule. Each refusal is forced at the moment the old life's `stopped` row is written; with the budget seam
// the call has already returned early. A restart whose old process may still run (E_PRECONDITION), a shutdown's refusal and a resume of a
// parked worker write no row. No sleeps: the waits are on the store's own rows and the record's in-flight promise.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The budget seam, as restart-early-return.test.cjs: manager.cjs destructures createBudget when it loads, so the wrap goes in first.
const RB = require('../../src/run/restart-budget.cjs');
const seam = { ends: null };
const realCreateBudget = RB.createBudget;
RB.createBudget = (ms, now) => {
  const real = realCreateBudget(ms, now);
  if (!seam.ends) return real;
  const ends = seam.ends;
  return { ...real, within: (p) => Promise.race([p, ends.then(() => RB.EARLY)]) };
};
test.after(() => { RB.createBudget = realCreateBudget; });

// The head seam: while armed, a head lookup waits for the test to release it, then answers a sha (a worktree here is no repository).
const GF = require('../../src/run/git-facts.cjs');
const headGate = { armed: false, held: [] };
const realRevParse = GF.revParseHeadResult;
GF.revParseHeadResult = async (cwd, o) => {
  if (!headGate.armed) return realRevParse(cwd, o);
  await new Promise((r) => headGate.held.push(r));
  return { sha: 'b'.repeat(40) };
};
test.after(() => { GF.revParseHeadResult = realRevParse; });

const { createRunManager } = require('../../src/run/index.cjs');
const P =require('../../src/run/process.cjs');
const PI = require('../../src/run/pid-identity.cjs');
const W = require('../../src/run/worker.cjs');
const RR = require('../../src/run/relaunch-refused.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');
const { createFakeCore, FakeCoreError } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => p.replace(/\\/g, '/');
const RUN = 'run-fake';

async function until(pred, ms) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
}

// A run manager over a fake core that keeps leases as the owner does (a dead row asking for release frees them) and refuses one named
// step once the old life's `stopped` row is down. `flags.refuse` names the step; `flags.endOn` is the row state that ends the budget.
function rig() {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-relaunch-refused-'));
  const data = fwd(path.join(sb, 'data'));
  const worktree = fwd(path.join(sb, 'wt'));
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore({ runId: RUN, resumeLineText: 'LINE' });
  const flags = { refuse: null, stopped: false, endOn: 'stopped', oldPid: null, onEnd: null };
  const armed = (what) => flags.stopped && flags.refuse === what;
  core.caller = { role: 'orchestrator', run_id: RUN };
  core.run = { assertNotPaused: async () => { if (armed('paused')) throw new FakeCoreError('E_PAUSED', `run ${RUN} is paused (operator:1), and a paused run starts no new work`, { run_id: RUN, paused_by: 'operator:1' }); return { paused: false }; } };
  let binds = 0;
  core.bindOpen = async () => { if (armed('bind')) throw new FakeCoreError('E_SUBSTRATE', 'the owner would not open a bind'); binds += 1; return { bind_id: `b${binds}`, pipe: `fake-pipe-${binds}` }; };
  core.bindRevoke = async () => ({});
  const write = core.worker.write;
  core.worker.write = async (row) => {
    const out = await write(row);
    if (row.state === 'dead' && row.release_leases) { // the owner's rule: a dead row asking for it releases what the worker holds
      const freed = [...core.leases.values()].filter((l) => l.holder === row.id && !l.released_at);
      for (const l of freed) l.released_at = Date.now();
      return { ...out, leases_released: freed.map((l) => ({ lease_id: l.id, task_id: l.task_id })) };
    }
    if (row.pid === flags.oldPid) {
      if (row.state === 'stopped') flags.stopped = true;
      if (row.state === flags.endOn && flags.onEnd) { const f = flags.onEnd; flags.onEnd = null; f(); }
      if (row.state === 'stopped' && flags.refuse === 'shutdown') m.refuseStarts();
    }
    return out;
  };
  const m = createRunManager({ core, dataDir: data, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  return { sb, data, worktree, core, flags, m, done: async () => { try { await m.shutdown(); } catch { /* best effort */ } cleanup(sb); } };
}

async function started(r) {
  const first = await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'hello', worker_id: 'w1', task_id: 't1' });
  await r.m._waitTurn('w1', 8000);
  r.flags.oldPid = first.pid;
  assert.ok(r.core.leases.get('t1') && !r.core.leases.get('t1').released_at, 'the worker holds its task lease');
  return first;
}

// The wakes the rows owe: every row, in order, through the publisher's own diff.
function deaths(core) {
  let prev = {}; const out = [];
  for (const row of core.rowsFor('w1')) {
    const d = diffWorkers({ prev, rows: [{ ...row, run_id: RUN }], runId: RUN, nowMs: 0, graceMs: 0 });
    prev = d.next; out.push(...d.events.filter((e) => e.event === 'death'));
  }
  return out;
}

// Run one restart that is refused, with or without the early return. -> { out } where out is the call's own answer.
async function refusedRestart(r, early) {
  if (early) r.flags.onEnd = (() => { let go; seam.ends = new Promise((res) => { go = res; }); return go; })();
  const out = await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000, mcp_budget_ms: 60000 }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  if (early) assert.ok(out.ok && out.ok.restart_path === 'early_return' && out.ok.relaunch_in_flight === true, `the call answered early: ${JSON.stringify(out.ok || out.err && out.err.message)}`);
  else assert.ok(out.err, 'the restart was refused');
  assert.ok(await until(() => !r.m._worker('w1').restartInFlight, 20000), 'the relaunch has ended');
  await r.m._worker('w1').queue;
  return out;
}

function assertOneDeath(r, code, out, early) {
  const rows = r.core.rowsFor('w1');
  const dead = rows.filter((x) => x.state === 'dead');
  assert.strictEqual(dead.length, 1, `exactly one dead row: ${JSON.stringify(rows.map((x) => x.state))}`);
  assert.strictEqual(rows[rows.length - 1].state, 'dead', 'the last row is the dead one');
  assert.ok(dead[0].death_established_by.startsWith(`relaunch refused: ${code}: `), dead[0].death_established_by);
  assert.strictEqual(dead[0].release_leases, true, 'the write asks for the worker\'s leases to be released');
  assert.ok(r.core.leases.get('t1').released_at, 'the lease is released');
  const ev = deaths(r.core);
  assert.strictEqual(ev.length, 1, `one death wake: ${JSON.stringify(ev)}`);
  assert.ok(ev[0].death_established_by.startsWith(`relaunch refused: ${code}: `));
  if (!early) { // the caller still gets its error, and the error names the row that was written
    assert.strictEqual(out.err.code, code);
    assert.strictEqual(out.err.detail.row_dead, true);
    assert.strictEqual(out.err.detail.lease_released, true);
    assert.match(out.err.message, /the worker row is now dead and its lease lease-1 was released/);
  }
}

const CASES = [
  ['paused', 'E_PAUSED', 'the run was paused during the pre-launch work'],
  ['bind', 'E_BIND', 'the bind was refused on the first attempt'],
  ['spawn', 'EACCES', 'the spawn threw'],
  ['register', 'E_SUBSTRATE', 'the spawn register refused the child'],
  ['late', 'E_SUBSTRATE', 'a step after the stop and before the launch threw'],
];

for (const [kind, code, what] of CASES) {
  for (const early of [true, false]) {
    test(`a relaunch refused after the stop (${what}) ends in one dead row, its lease released, one death wake, ${early ? 'after the call answered early' : 'with the error to the caller'}`, async () => {
      const r = rig();
      const spawnWorker = P.spawnWorker; const registerSpawn = PI.registerSpawn; const homeNote = require('../../src/run/home-tree-note.cjs'); const note = homeNote.note;
      try {
        await started(r);
        r.flags.refuse = kind;
        P.spawnWorker = (o) => { if (r.flags.stopped && kind === 'spawn') throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }); return spawnWorker(o); };
        PI.registerSpawn = (w, child, dir, k) => {
          if (!(r.flags.stopped && kind === 'register')) return registerSpawn(w, child, dir, k);
          try { child.kill(); } catch { /* it may already be gone */ } // the child handle's own pid: the real refusal ends the child as well
          const e = Object.assign(new Error('the spawn register could not be written'), { code: 'E_SUBSTRATE', detail: { worker_id: w.id, reason: 'spawn_register' } });
          Object.defineProperty(e, 'teardown', { value: Promise.resolve(), enumerable: false });
          throw e;
        };
        homeNote.note = async (...a) => { if (r.flags.stopped && kind === 'late') throw new FakeCoreError('E_SUBSTRATE', 'the tree note could not be read'); return note(...a); };
        const out = await refusedRestart(r, early);
        assertOneDeath(r, code, out, early);
      } finally {
        P.spawnWorker = spawnWorker; PI.registerSpawn = registerSpawn; homeNote.note = note; seam.ends = null;
        await r.done();
      }
    });
  }
}

// The stop's own terminal row asked for the worker's head; the answer is restated as the settled state once git replies. A refusal that
// lands first must leave `dead` as that state, or the late answer writes `stopped` back over the death (and no wake follows).
test('a head lookup still pending from the stop does not write stopped back over the refused relaunch\'s dead row', async () => {
  const r = rig();
  try {
    await started(r);
    await r.m._worker('w1').queue;
    r.flags.refuse = 'bind';
    headGate.armed = true;
    const out = await refusedRestart(r, false);
    assert.strictEqual(out.err.detail.row_dead, true);
    assert.ok(headGate.held.length > 0, 'the head lookup of the stop is still waiting');
    headGate.armed = false; for (const f of headGate.held.splice(0)) f();
    assert.ok(await until(() => r.core.rowsFor('w1').some((x) => x.head_sha), 10000), 'the head follow-up row landed');
    await r.m._worker('w1').queue;
    const rows = r.core.rowsFor('w1');
    assert.strictEqual(rows[rows.length - 1].state, 'dead', JSON.stringify(rows.map((x) => x.state)));
    assert.strictEqual(r.m._worker('w1').settledState, 'dead');
    assert.strictEqual(deaths(r.core).length, 1);
  } finally { headGate.armed = false; for (const f of headGate.held.splice(0)) f(); await r.done(); }
});

test('a restart whose old process did not end writes no dead row: the worker is still running, and no death wake follows (early return or not)', async () => {
  for (const early of [true, false]) {
    const r = rig();
    const gracefulStop = P.gracefulStop; const killWorker = PI.killWorker; const waitExit = W.waitExit;
    try {
      await started(r);
      r.flags.endOn = 'stopping'; // the stop never writes `stopped` here: the budget ends at the `stopping` row
      P.gracefulStop = async () => ({ graceful: false, ms: 0 });
      PI.killWorker = async () => ({ tree: null, pidKill: { signalled: false }, identity: null, refused: { refused: 'identity', kind: 'unverifiable', detail: 'not proven to be this worker' } });
      W.waitExit = async () => null;
      const out = await refusedRestart(r, early);
      if (!early) { assert.strictEqual(out.err.code, 'E_PRECONDITION'); assert.strictEqual(out.err.detail.old_process_may_be_live, true); }
      const rows = r.core.rowsFor('w1');
      assert.strictEqual(rows.some((x) => x.state === 'dead'), false, JSON.stringify(rows.map((x) => x.state)));
      assert.strictEqual(rows[rows.length - 1].state, 'running', 'the row went back to what it was');
      assert.strictEqual(deaths(r.core).length, 0);
      assert.ok(!r.core.leases.get('t1').released_at, 'the lease stays with the worker that still runs');
      assert.ok(P.pidAlive(r.flags.oldPid), 'the old process is still running');
    } finally {
      P.gracefulStop = gracefulStop; PI.killWorker = killWorker; W.waitExit = waitExit; seam.ends = null;
      await r.done();
    }
  }
});

test('a start refused for the shutdown after the stop writes no dead row', async () => {
  const r = rig();
  try {
    await started(r);
    r.flags.refuse = 'shutdown';
    const out = await refusedRestart(r, false);
    assert.strictEqual(out.err.code, 'E_SHUTDOWN');
    const rows = r.core.rowsFor('w1');
    assert.strictEqual(rows.some((x) => x.state === 'dead'), false, JSON.stringify(rows.map((x) => x.state)));
    assert.strictEqual(rows[rows.length - 1].state, 'stopped');
    assert.ok(!r.core.leases.get('t1').released_at);
  } finally { await r.done(); }
});

test('which refusals owe a dead row: only a stopped record with no child, never a resume, a live-old-process or a stop in progress; the argv refusal always', () => {
  const rec = (o) => ({ state: 'stopped', child: null, stopRequested: false, ...o });
  const E = (code, detail) => Object.assign(new Error('x'), { code, detail });
  assert.strictEqual(RR.owed(rec(), E('E_PAUSED'), false, true), true);
  assert.strictEqual(RR.owed(rec(), E('E_FILES_OVERLAP'), false, false), false, 'a refusal before the stop and the hold changed nothing');
  assert.strictEqual(RR.owed(rec(), E('E_PAUSED'), true, true), false, 'a resume goes back to parked');
  assert.strictEqual(RR.owed(rec({ state: 'starting' }), E('E_BIND'), false, true), false, 'a failed attempt that a second launch replaces owes its row to the fallback');
  assert.strictEqual(RR.owed(rec({ state: 'idle' }), E('E_BIND'), false, true), false);
  assert.strictEqual(RR.owed(rec({ child: {} }), E('E_BIND'), false, true), false, 'a child handle: a process may exist');
  assert.strictEqual(RR.owed(rec({ stopRequested: true }), E('E_BIND'), false, true), false);
  assert.strictEqual(RR.owed(rec(), E('E_PRECONDITION', { old_process_may_be_live: true }), false, true), false);
  assert.strictEqual(RR.owed(rec(), E('E_SUBSTRATE', { reason: 'stopped_during_launch' }), false, true), false);
  assert.strictEqual(RR.owed(rec(), E('E_SHUTDOWN'), false, true), false);
  assert.strictEqual(RR.owed(rec({ state: 'idle', child: {} }), E('E_ARGS', { reason: 'argv_too_long', path: 'restart-stopped' }), true, false), true, 'the oversized-line refusal is unchanged: always');
  assert.strictEqual(RR.owed(rec(), 'a string', false, true), false);
});

// The refusal that was handled first: a Codex relaunch whose command line is over the cap after the old process was stopped. Unchanged:
// dead, leases released, the established-by text, and the message saying so.
test('an oversized relaunch line after the stop still writes dead with the lease released, exactly as before', { skip: process.platform !== 'win32' }, async () => {
  const { openCore } = require('../../src/core/index.cjs');
  const { sandbox, callerFor } = require('../core/helpers.cjs');
  const FAKE_CODEX = path.resolve(__dirname, 'fakes/fake-codex.cjs').replace(/\\/g, '/');
  const dir = sandbox();
  const gate = `${dir}/codex-turn.gate`; // never written: the fake's turn stays open, so the old process runs until the restart stops it
  process.env.FAKE_CODEX_GATE_FILE = gate;
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'argv-refused-run' }), embed: false });
  const wt = `${dir}/wt`; fs.mkdirSync(wt, { recursive: true });
  let m = null;
  try {
    await core.run.attach({ adapter_pid: process.pid });
    m = createRunManager({ core: core.harness(), dataDir: dir, runId: 'argv-refused-run', paths: { claudeExe: FAKE_CODEX, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json').replace(/\\/g, '/') } });
    const task = await core.task.create({ spec: 'small spec', files_owned: ['src/a.js'] });
    await m.spawn({ substrate: 'codex', worktree: wt, worker_id: 'c1', task_id: task.id });
    m._worker('c1').model = 'm'.repeat(40000); // the relaunch's own line cannot fit, stdin or not
    await assert.rejects(m.restart({ worker_id: 'c1', first_turn_timeout_ms: 5000 }), (e) => {
      assert.strictEqual(e.code, 'E_ARGS');
      assert.strictEqual(e.detail.reason, 'argv_too_long');
      assert.strictEqual(e.detail.row_dead, true);
      assert.strictEqual(e.detail.lease_released, true);
      assert.match(e.message, /the worker row is now dead and its lease \S+ was released/);
      return true;
    });
    const row = await core.worker.get({ worker_id: 'c1' });
    assert.strictEqual(row.state, 'dead');
    assert.strictEqual(row.death_established_by, 'relaunch refused: the command line was too long, so no process was started');
    const t = await core.task.get({ task_id: task.id });
    assert.notStrictEqual(t.lease && t.lease.holder, 'c1', 'the dead worker does not keep the lease');
    assert.strictEqual(t.state, 'open');
  } finally {
    delete process.env.FAKE_CODEX_GATE_FILE;
    if (m) { try { await m.shutdown(); } catch { /* best effort */ } }
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
});
