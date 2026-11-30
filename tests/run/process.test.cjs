'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// Process primitives: liveness, the refusal to kill anything that is not a pid, graceful stop.

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const P = require('../../src/run/process.cjs');
const { waitLine } = require('../helpers/wait.cjs');
const G = require('../helpers/proc-gone.cjs'); // "gone" by the child's own handle: a bare pid may be handed to another process (ADR 0039)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A hang guard, not a budget: the runner's 60 s cap leaves this test little room on a slow host (worktree-helpers' guarded).
const HANG_GUARD_MS = 240000;

test('pidAlive is true for this process and false for a pid that cannot exist', () => {
  assert.equal(P.pidAlive(process.pid), true);
  assert.equal(P.pidAlive(0), false);
  assert.equal(P.pidAlive(-1), false);
  assert.equal(P.pidAlive(1.5), false);
  assert.equal(P.pidAlive(null), false);
  assert.equal(P.pidAlive('4'), false, 'a string is not a pid');
});

test('pidAlive reads a live child alive, and a killed child exits', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { windowsHide: true });
  await sleep(150);
  assert.equal(P.pidAlive(child.pid), true);
  P.killPid(child, 'SIGKILL');
  const ms = await P.waitPidGone(child.pid, { timeoutMs: 10000 });
  assert.ok(ms !== null, 'the pid must disappear');
  assert.ok(await G.childExited(child), 'the killed child must have exited');
});

test('kill refuses anything that is not a positive integer pid', () => {
  for (const bad of [0, -1, 1.5, '1234', null, undefined, NaN, 'claude.exe']) {
    assert.throws(() => P.killPid(bad), (e) => e.code === 'E_ARGS', 'must refuse ' + String(bad));
  }
  assert.throws(() => P.assertPid('node.exe'), (e) => e.code === 'E_ARGS');
});

test('killPid on a pid that is already gone reports the failure rather than throwing', async () => {
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  await new Promise((r) => child.on('exit', r));
  await sleep(50);
  const r = P.killPid(child, 'SIGKILL');
  assert.equal(r.signalled, false);
  assert.equal(r.pid, child.pid);
  assert.ok(r.error);
});

test('gracefulStop closes stdin and resolves when the child exits', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume();'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const r = await P.gracefulStop(child, 8000);
  assert.equal(r.graceful, true);
  assert.equal(r.timed_out, false);
  assert.equal(r.exit_code, 0);
});

test('gracefulStop reports a timeout instead of claiming success', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume();setTimeout(()=>{},60000)'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const r = await P.gracefulStop(child, 500);
  assert.equal(r.graceful, false);
  assert.equal(r.timed_out, true);
  P.killPid(child, 'SIGKILL');
  await P.waitPidGone(child.pid, { timeoutMs: 5000 });
});

// childPids' query runs the stand-in command below through the real execFile, so the timeout option is honoured for real.
const asQuery = (script, seen) => (file, args, opts, cb) => {
  if (seen) seen.opts = opts;
  const cp = require('node:child_process').execFile(process.execPath, ['-e', script], opts, cb);
  if (seen) seen.cp = cp;
  return cp;
};

test('childPids ends a query that never answers at its bound and kills it', async (t) => {
  if (process.platform !== 'win32') return t.skip('the query is a Windows one');
  const seen = {};
  const t0 = Date.now();
  const kids = await P.childPids(process.pid, { timeoutMs: 300, exec: asQuery('setTimeout(()=>{},60000)', seen) });
  assert.deepEqual(kids, []);
  assert.ok(Date.now() - t0 < 10000, 'it must end near its bound, took ' + (Date.now() - t0));
  assert.equal(seen.opts.timeout, 300);
  assert.ok(await G.childExited(seen.cp), 'the stalled query must have been killed by its handle');
});

test('childPids answers the descendants of a pid from a query that returns, and defaults to the snapshot cap', async (t) => {
  if (process.platform !== 'win32') return t.skip('the query is a Windows one');
  const rows = [{ p: 5, pp: 1, c: 1000 }, { p: 11, pp: 5, c: 2000 }, { p: 12, pp: 11, c: 3000 }, { p: 13, pp: 99, c: 4000 }];
  const seen = {};
  const kids = await P.childPids(5, { exec: asQuery('console.log(' + JSON.stringify(JSON.stringify(rows)) + ')', seen) });
  assert.deepEqual(kids.sort((a, b) => a - b), [11, 12]);
  assert.equal(seen.opts.timeout, require('../../src/core/proc-identity.cjs').SNAPSHOT_TIMEOUT_MS);
});

// A reused pid gives a dead parent's orphans to a new process: the listing keeps the kill path's rule (a descendant was created
// at or after its parent, from one snapshot; a child whose creation time cannot be read under a parent whose time is known is
// refused; a parent with no readable time checks nothing), so it never lists what killTree would leave alone.
test('childPids lists only processes created at or after their parent, by the kill path\'s rule', async (t) => {
  if (process.platform !== 'win32') return t.skip('the query is a Windows one');
  const list = (rows) => P.childPids(5, { exec: asQuery('console.log(' + JSON.stringify(JSON.stringify(rows)) + ')') });
  const root = { p: 5, pp: 1, c: 1000 };
  assert.deepEqual((await list([root, { p: 11, pp: 5, c: 1000 }, { p: 12, pp: 5, c: 2000 }])).sort((a, b) => a - b), [11, 12], 'created at the parent\'s time or later');
  const orphan = await list([root, { p: 20, pp: 5, c: 999 }, { p: 21, pp: 5, c: 1500 }]);
  assert.deepEqual(orphan, [21], 'a process created before its parent is not a child');
  const tree = await list([root, { p: 30, pp: 5, c: 500 }, { p: 31, pp: 30, c: 600 }, { p: 32, pp: 5, c: 1200 }, { p: 33, pp: 32, c: 1300 }]);
  assert.deepEqual(tree.sort((a, b) => a - b), [32, 33], 'a rejected process takes its subtree with it');
  assert.deepEqual(await list([root, { p: 40, pp: 5, c: null }, { p: 41, pp: 40, c: 5000 }]), [], 'an unreadable creation time under a known parent is refused, as killTree does');
  assert.deepEqual((await list([{ p: 5, pp: 1, c: null }, { p: 50, pp: 5, c: 10 }])), [50], 'a parent with no readable creation time checks nothing, as killTree\'s walk does');
  assert.deepEqual(await list([{ p: 60, pp: 5, c: 10 }]), [], 'a root absent from the snapshot has no listed descendants');
});

test('childPids finds a real grandchild and killTree removes the subtree', { timeout: HANG_GUARD_MS }, async (t) => {
  if (process.platform !== 'win32') return t.skip('subtree measurement is a Windows question here');
  // The parent reports the grandchild's pid once it has spawned it. A parent with no grandchild at all still has a console-host child on
  // Windows, so asking only for "some child" would pass without one: the grandchild's own pid must be among the answer.
  // Both fixtures live 300 s, far longer than any stall the test can sit through before killTree, so a slow machine cannot end them first
  // and read as a product failure; the finally below ends whatever is still running if the test fails early.
  const src = 'const{spawn}=require("child_process");const k=spawn(process.execPath,["-e","setTimeout(()=>{},300000)"],{stdio:"ignore"});console.log(JSON.stringify({grandchild:k.pid}));setTimeout(()=>{},300000)';
  const parent = spawn(process.execPath, ['-e', src], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const born = new Map(); // every child seen, by pid and creation time: the identity cleanup ends them by
  try {
    const { grandchild } = await waitLine(parent.stdout, 'grandchild');
    const first = await P.createdOf(grandchild);
    if (first) born.set(grandchild, first.created);
    const kids = await P.childPids(parent.pid);
    assert.ok(kids.includes(grandchild), 'the grandchild ' + grandchild + ' must be visible: ' + JSON.stringify(kids));
    for (const k of kids) { const c = await P.createdOf(k); if (c) born.set(k, c.created); }
    const r = await P.killTree(parent); // ADR 0039: the live handle is the identity
    assert.equal(r.method, 'snapshot-tree');
    assert.deepEqual(r.identity, { via: 'handle' });
    assert.ok(r.terminated >= 2, JSON.stringify(r));
    await P.waitPidGone(parent.pid, { timeoutMs: 8000 });
    // TerminateProcess lands before the exit is observable, and a freed pid can be issued again within the
    // wait, so a descendant is gone when its pid no longer answers or answers with another creation time.
    for (const k of kids) {
      const deadline = Date.now() + 8000;
      let gone = false;
      while (!gone && Date.now() < deadline) {
        if (!P.pidAlive(k)) gone = true;
        else if (born.has(k)) { const c = await P.createdOf(k); gone = !c || c.created !== born.get(k); }
        if (!gone) await sleep(50);
      }
      assert.ok(gone, 'descendant ' + k + ' must be gone');
    }
  } finally {
    if (P.pidAlive(parent.pid)) await P.killTree(parent).catch(() => {});
    // If the tree kill did nothing the parent is still running: end it directly through its live child handle.
    if (parent.exitCode === null && parent.signalCode === null) { try { P.killPid(parent, 'SIGKILL'); } catch { /* already gone */ } }
    for (const [pid, created] of born) {
      if (!P.pidAlive(pid)) continue;
      const c = await P.createdOf(pid); // only the process recorded, never a later holder of a reused pid
      if (c && c.created === created) await P.killPid({ pid, created }, 'SIGKILL').catch(() => {});
    }
  }
});
