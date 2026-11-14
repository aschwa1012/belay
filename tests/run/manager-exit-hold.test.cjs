'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// The pid poll holds a death for the child's own exit event (src/run/manager.cjs POLL_EXIT_HOLD_MS), so the
// first dead row, and the wake built from it, carries the exit code the late event delivers. Past the bound
// it settles as before: null code, established by pid-poll.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { POLL_EXIT_HOLD_MS } = require('../../src/run/worker.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const P = require('../../src/run/process.cjs');
const G = require('../helpers/proc-gone.cjs'); // "gone" by identity: a bare pid may be handed to another process (ADR 0039)

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-hold-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: d.split(path.sep).join('/'), worktree: path.join(d, 'wt').split(path.sep).join('/') };
}

function mgr(sb, core) {
  return createRunManager({
    core, dataDir: sb.data, runId: 'run-test',
    paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') },
  });
}

// Hold the operating system's exit notice for a child: late by delayMs, or never (null) until the returned release() is called.
// This relies on a Node internal. Node closes the child's process handle inside `_handle.onexit`, so holding that call keeps the
// handle open (Windows cannot give the pid to another process) and child.exitCode null: the state a late exit notice really
// produces. Holding only the 'exit' emit is not the same state: the handle is already closed, the pid is free while the exit is
// "pending", and another process can take it, so the pid poll never reads a death (a state production never reaches).
function holdExit(child, delayMs) {
  const h = child._handle;
  assert.equal(typeof (h && h.onexit), 'function',
    'this test relies on the Node internal child._handle.onexit, which this Node does not have: update holdExit for the new Node');
  const onexit = h.onexit;
  let held = null;
  const release = () => { if (!held) return; const a = held; held = null; onexit.apply(h, a); };
  h.onexit = function (...a) { held = a; if (delayMs != null) setTimeout(release, delayMs); };
  return release;
}

// Spawn, make the child's exit notice late (delayMs) or never (null), kill it by its exact pid, and
// return the first `dead` row the core saw plus how long it took to appear.
async function killWithExitLag(id, delayMs) {
  const sb = sandbox();
  const core = createFakeCore();
  const m = mgr(sb, core);
  let release = () => {};
  try {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: id });
    const w = m._worker(id);
    release = holdExit(w.child, delayMs);
    const t0 = Date.now();
    assert.ok(require('../crash.cjs').crash(w.child), 'the worker is ended by the handle its manager holds');
    let dead;
    while (!(dead = core.rowsFor(id).find((r) => r.state === 'dead'))) {
      assert.ok(Date.now() - t0 < POLL_EXIT_HOLD_MS + 8000, 'no dead row');
      await sleep(25);
    }
    return { dead, ms: Date.now() - t0 };
  } finally { release(); await m.shutdown(); cleanup(sb.data); }
}

test('a late exit event: the first dead row carries the integer exit code, established by the exit event', async () => {
  const { dead, ms } = await killWithExitLag('hold1', 2500);
  assert.ok(Number.isInteger(dead.exit_code), `exit_code ${dead.exit_code}`);
  assert.match(dead.death_established_by, /exit-event/);
  assert.ok(ms >= 2000, `the death was held for the event (${ms} ms)`);
});

test('an exit event that never comes: the death settles after the bound with a null code, by pid-poll', async () => {
  const { dead, ms } = await killWithExitLag('hold2', null);
  assert.equal(dead.exit_code == null, true);
  assert.equal(dead.death_established_by, 'pid-poll');
  assert.ok(ms >= POLL_EXIT_HOLD_MS - 100, `held for the bound (${ms} ms)`);
});

// A held death must not leave stop or restart working around an unsettled record: stop writes the terminal row
// and restart gives the old life its dead row before relaunching.
async function heldDeath(id, m, core, sb, releases) {
  await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: id });
  const w = m._worker(id);
  // The notice never arrives: only the pid poll settles a held death, at POLL_EXIT_HOLD_MS (6000). The handle stays open, so the pid
  // is not free for another process to take while the death is pending.
  releases.push(holdExit(w.child, null));
  const oldPid = w.pid;
  const oldId = await G.identify(oldPid); // while it lives
  assert.ok(require('../crash.cjs').crash(w.child), 'the worker is ended by the handle its manager holds');
  assert.ok(await G.waitGone(oldId, { deadlineMs: 15000, intervalMs: 20 }), `the killed worker (pid ${oldPid}) is still alive`);
  assert.equal(w.settled, false, 'premise: the death is held, not settled');
  return oldPid;
}

test('stop during the hold settles the held death and writes a stopped row at once', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const releases = [];
  try {
    await heldDeath('hold3', m, core, sb, releases);
    const t0 = Date.now();
    await m.stop({ worker_id: 'hold3' });
    // The exit event never comes, so a stop that waited for the held death would sit out the pid-poll settle
    // (POLL_EXIT_HOLD_MS, 6,000 ms, from the poll's first sight of the death); 4000 leaves more than 2 s of runner lag.
    assert.ok(Date.now() - t0 < 4000, 'stop did not wait out the hold');
    assert.equal(core.currentWorker('hold3').state, 'stopped');
  } finally { releases.forEach((r) => r()); await m.shutdown(); cleanup(sb.data); }
});

test('restart during the hold gives the old life its dead row before the relaunch', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const releases = [];
  try {
    const oldPid = await heldDeath('hold4', m, core, sb, releases);
    await m.restart({ worker_id: 'hold4', first_turn_timeout_ms: 20000 });
    const rows = core.rowsFor('hold4');
    assert.ok(rows.some((r) => r.state === 'dead' && r.pid === oldPid), JSON.stringify(rows.map((r) => [r.state, r.pid])));
  } finally { releases.forEach((r) => r()); await m.shutdown(); cleanup(sb.data); }
});

// A worker that has not yet said ready (FAKE_HANG: no output at all) is held for its exit event too. Otherwise the poll
// settles its death by pid-poll with a null code before the late event arrives, and the wake is built from that row.
test('a starting worker killed by exact pid, its exit event late: the first dead row carries the integer exit code', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); let release = () => {};
  try {
    process.env.FAKE_HANG = '1';
    m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: 'hold5', first_turn_timeout_ms: 30000 }).catch(() => {});
    let w;
    const t0 = Date.now();
    while (!((w = m._worker('hold5')) && w.child && w.pid)) { assert.ok(Date.now() - t0 < 20000, 'no child'); await sleep(10); }
    delete process.env.FAKE_HANG;
    assert.ok(!w.readyAt, 'premise: the worker is not ready');
    release = holdExit(w.child, 2500); // the OS exit notice is late; the 1 s poll sees the death first
    assert.ok(require('../crash.cjs').crash(w.child), 'the worker is ended by the handle its manager holds');
    let dead;
    while (!(dead = core.rowsFor('hold5').find((r) => r.state === 'dead'))) { assert.ok(Date.now() - t0 < 30000, 'no dead row'); await sleep(25); }
    assert.ok(Number.isInteger(dead.exit_code) || typeof dead.exit_signal === 'string', JSON.stringify([dead.exit_code, dead.exit_signal, dead.death_established_by]));
    assert.match(dead.death_established_by, /exit-event/);
  } finally { release(); delete process.env.FAKE_HANG; await m.shutdown(); cleanup(sb.data); }
});
