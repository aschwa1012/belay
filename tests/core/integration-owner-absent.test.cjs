'use strict';
require('../helpers/tmp.cjs');
// integration-owner-absent.test.cjs — how a merge reads the owner of an earlier `merging` row whose pid answers alive. A pid that
// answers alive and is then missing from a process snapshot that READ CORRECTLY has exited (a dead owner's pid is quickly reused by
// short-lived processes), so the owner is gone. A snapshot that failed, timed out, came back empty or partial says nothing about the
// pid, and a listed pid is judged by its creation time exactly as before. Every case drives the decision through its seams (the
// liveness answer and the snapshot): no process id is reused, nothing sleeps, no process is started.

const { test } = require('node:test');
const assert = require('node:assert');
const { ownerGone } = require('../../src/core/methods-integration.cjs');
const ID = require('../../src/core/proc-identity.cjs');

const PID = 424242;
const T = 1_700_000_000_000;
const row = (over = {}) => ({ owner_pid: PID, owner_boot: T, ...over });
const snap = (entries) => new Map(entries.map(([pid, created, image = 'node.exe']) => [pid, { ppid: 1, created, image }]));
// The one snapshot a decision may take, counted: a second one to "confirm" would be a defect.
function seam(snapshot) {
  const calls = { n: 0 };
  const look = (pid) => ID.lookup(pid, { snapshot: async () => { calls.n++; if (snapshot instanceof Error) throw snapshot; return snapshot; } });
  return { look, calls, alive: () => true };
}

test('pid alive, a snapshot that read correctly does not list it: the owner is gone, and one snapshot decided it', async () => {
  const s = seam(snap([[process.pid, T - 5], [4, T]]));
  const o = await ownerGone(row(), s);
  assert.strictEqual(o.gone, true);
  assert.match(o.why, /does not list it: it has exited/);
  assert.strictEqual(s.calls.n, 1);
});

test('pid alive, the snapshot failed, timed out or was unreadable: refused as before, and it says the snapshot could not be read', async () => {
  for (const failed of [null, new Error('timed out')]) {
    const s = seam(failed);
    const o = await ownerGone(row(), s);
    assert.strictEqual(o.gone, false, String(failed));
    assert.strictEqual(o.proven, false);
    assert.match(o.why, /the process snapshot could not be read/);
    assert.doesNotMatch(o.why, /creation time could not be read/);
  }
});

test('pid alive, an empty or partial snapshot (it does not even list this process): refused, never read as absent', async () => {
  for (const partial of [new Map(), snap([[4, T]])]) {
    const o = await ownerGone(row(), seam(partial));
    assert.strictEqual(o.gone, false);
    assert.strictEqual(o.proven, false);
    assert.match(o.why, /could not be read/);
  }
});

test('pid alive, listed, created when the row records: the owner is live and proven (busy)', async () => {
  const o = await ownerGone(row(), seam(snap([[process.pid, T - 5], [PID, T]])));
  assert.deepStrictEqual([o.gone, o.proven], [false, true]);
  assert.match(o.why, /as the row records/);
});

test('pid alive, listed, created at another time than the row records: a reused pid, the owner is gone', async () => {
  const o = await ownerGone(row(), seam(snap([[process.pid, T - 5], [PID, T + 3000]])));
  assert.strictEqual(o.gone, true);
  assert.match(o.why, /was created at/);
});

test('pid alive, listed without a parseable creation time: refused, not read as absent', async () => {
  const o = await ownerGone(row(), seam(snap([[process.pid, T - 5], [PID, null]])));
  assert.deepStrictEqual([o.gone, o.proven], [false, false]);
  assert.match(o.why, /lists it without a creation time/);
});

test('pid alive, listed, the row recorded no creation time: refused, as before', async () => {
  const o = await ownerGone(row({ owner_boot: null }), seam(snap([[process.pid, T - 5], [PID, T]])));
  assert.deepStrictEqual([o.gone, o.proven], [false, false]);
  assert.match(o.why, /recorded no creation time/);
});

test('a pid that does not answer alive is gone without a snapshot', async () => {
  const s = { ...seam(snap([])), alive: () => false };
  const o = await ownerGone(row(), s);
  assert.strictEqual(o.gone, true);
  assert.strictEqual(s.calls.n, 0);
});

test('lookup reports read and listed apart: a read snapshot lacking the pid is read, an unreadable one is not', async () => {
  const absent = await ID.lookup(PID, { snapshot: async () => snap([[process.pid, T]]) });
  assert.deepStrictEqual([absent.read, absent.listed, absent.created], [true, false, null]);
  const failed = await ID.lookup(PID, { snapshot: async () => null });
  assert.deepStrictEqual([failed.read, failed.listed], [false, false]);
  const listed = await ID.lookup(PID, { snapshot: async () => snap([[process.pid, T], [PID, T + 1, 'git.exe']]) });
  assert.deepStrictEqual([listed.read, listed.listed, listed.created, listed.image], [true, true, T + 1, 'git.exe']);
});
