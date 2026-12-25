'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// launch-guard.test.cjs — what src/run/launch-guard.cjs and the spawn path guarantee: a settings.json that is not the bytes belay wrote refuses
// the launch (E_SETTINGS_MISMATCH) and settles the worker dead, a restored file launches again, a stop always goes through, an adopting
// manager regenerates the file from its record, and a failed spawn leaves no record or directory. Driven over the fake executable.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const L = require('../../src/run/launch.cjs');
const P = require('../../src/run/process.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const G = require('../helpers/proc-gone.cjs'); // "gone" by identity: a bare pid may be handed to another process (ADR 0039)

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json');

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-lg-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { d, data: fwd(d), worktree: fwd(path.join(d, 'wt')) };
}
const mgr = (sb, core, userSettings = USER_SETTINGS) => createRunManager({ // a test that names its own settings file breaks it to fail the write of the launch files, which only a locked launch does
  core, dataDir: sb.data, runId: 'run-lg', agentDefaults: userSettings === USER_SETTINGS ? null : { types: {}, path: null, surface: 'locked' }, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings },
});
const settingsFile = (sb, id) => path.join(L.workerDir(sb.data, id), 'settings.json');
const settingsOf = (sb, id) => JSON.parse(fs.readFileSync(settingsFile(sb, id), 'utf8'));
const plant = (sb, id) => fs.writeFileSync(settingsFile(sb, id), JSON.stringify({ ...settingsOf(sb, id), autoDreamEnabled: true }));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };
const spawnOpts = (sb, id) => ({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'hi', worker_id: id });

// A spawn returns before its creation time is read (pid-identity.cjs), and an adopter that meets the row still pending refuses to kill by a guess
// (ADR 0039). The adopt-and-stop test holds the read back and adopts once it lands, as an adapter that died later leaves it.
async function spawnLanded(m, core, spec, stallMs = 1500) {
  const createdOf = P.createdOf; P.createdOf = (pid, o) => new Promise((r) => setTimeout(r, stallMs)).then(() => createdOf(pid, o));
  const row = await m.spawn(spec).finally(() => { P.createdOf = createdOf; });
  for (const end = Date.now() + 15000; core.currentWorker(spec.worker_id).pid_created == null; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, `the creation time of pid ${row.pid} landed on the row`);
  return row;
}

test('wait after a refused resume of a parked worker answers dead, not paused', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const id = 'w-wpark';
  try {
    await m.spawn(spawnOpts(sb, id));
    await m.pause({ worker_id: id, by: 'test' });
    assert.equal((await m.wait({ worker_ids: [id], timeout_ms: 5000 })).event, 'paused', 'before the refusal the park is what wait answers');
    plant(sb, id);
    await assert.rejects(m.resume({ worker_id: id, by: 'test' }), (e) => e.code === 'E_SETTINGS_MISMATCH');
    assert.equal(core.currentWorker(id).state, 'dead');
    const r = await m.wait({ worker_ids: [id], timeout_ms: 5000 });
    assert.equal(r.event, 'dead');
    assert.equal(r.established_by, 'settings_mismatch');
    assert.equal(r.already, true);
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('wait after a refused restart of a stopped worker answers dead, not stopped', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const id = 'w-wstop';
  try {
    await m.spawn(spawnOpts(sb, id));
    await m.stop({ worker_id: id, mode: 'kill', timeout_ms: 8000 });
    assert.equal((await m.wait({ worker_ids: [id], timeout_ms: 5000 })).event, 'stopped');
    plant(sb, id);
    await assert.rejects(m.restart({ worker_id: id, first_turn_timeout_ms: 45000 }), (e) => e.code === 'E_SETTINGS_MISMATCH');
    const r = await m.wait({ worker_ids: [id], timeout_ms: 5000 });
    assert.equal(r.event, 'dead');
    assert.equal(r.established_by, 'settings_mismatch');
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

// A refusal on the FIRST launch: the worker has no earlier settled life, so only the refusal itself can settle it.
test('wait after a refused first launch answers dead at once, not timed_out', async () => {
  const sb = sandbox(); const core = createFakeCore(); const id = 'w-first';
  const realWrite = core.worker.write;
  // The seam: when the `starting` row is written, the settings.json is changed, which the launch then refuses.
  core.worker.write = async (r, ...rest) => {
    const out = await realWrite.call(core.worker, r, ...rest);
    if (r && r.id === id && r.state === 'starting') plant(sb, id);
    return out;
  };
  const m = mgr(sb, core);
  try {
    await assert.rejects(m.spawn(spawnOpts(sb, id)), (e) => e.code === 'E_SETTINGS_MISMATCH');
    assert.equal(core.currentWorker(id).state, 'dead');
    const t0 = Date.now();
    const r = await m.wait({ worker_ids: [id], timeout_ms: 3000 });
    assert.equal(r.event, 'dead', JSON.stringify(r));
    assert.equal(r.established_by, 'settings_mismatch');
    assert.equal(r.already, true);
    assert.ok(Date.now() - t0 < 2000, 'answered from the settled record, not by waiting out the timeout');
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('relaunch: the same manager refuses a settings.json that is not what it wrote, launches nothing, and confirms the dead row', async () => {
  const name = 'an extra key'; const edit = (st) => ({ ...st, autoDreamEnabled: true });
  {
    const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const id = 'w-same';
    try {
      await m.spawn(spawnOpts(sb, id));
      await m.stop({ worker_id: id, mode: 'kill', timeout_ms: 8000 });
      const launches = m._worker(id).launches;
      const planted = edit(settingsOf(sb, id));
      fs.writeFileSync(settingsFile(sb, id), typeof planted === 'string' ? planted : JSON.stringify(planted));
      let err = null;
      try { await m.restart({ worker_id: id, first_turn_timeout_ms: 45000 }); } catch (e) { err = e; }
      assert.ok(err && err.code === 'E_SETTINGS_MISMATCH', name + ': ' + (err && err.code));
      assert.equal(m._worker(id).launches, launches, name + ': nothing was launched');
      assert.equal(err.detail.reason, 'settings_changed', name);
      const cur = core.currentWorker(id);
      assert.equal(cur.state, 'dead', name);
      assert.equal(cur.death_established_by, 'settings_mismatch', name);
      assert.equal(err.detail.dead_row.seq, cur.seq, name + ': the error carries the row that was written, already confirmed');
      assert.equal(err.detail.dead_row.state, 'dead');
    } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
  }
});

test('relaunch: after a refusal the restored settings.json launches again and reports a running worker, not a false dead pid', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const id = 'w-reset';
  try {
    await m.spawn(spawnOpts(sb, id));
    await m.stop({ worker_id: id, mode: 'kill', timeout_ms: 8000 });
    const good = fs.readFileSync(settingsFile(sb, id));
    plant(sb, id);
    await assert.rejects(m.restart({ worker_id: id, first_turn_timeout_ms: 45000 }), (e) => e.code === 'E_SETTINGS_MISMATCH');
    assert.equal(m._worker(id).launchFailed, true);
    fs.writeFileSync(settingsFile(sb, id), good);
    const again = await m.restart({ worker_id: id, first_turn_timeout_ms: 45000 });
    assert.equal(m._worker(id).launchFailed, false, 'the refusal is over once the cause is gone');
    assert.equal(core.currentWorker(id).state, 'running');
    assert.ok(again && alive(m._worker(id).pid));
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('resume: a refused resume does not leave the worker paused in that manager, so a restart is allowed once the cause is gone', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core); const id = 'w-parkref';
  try {
    await m.spawn(spawnOpts(sb, id));
    await m.pause({ worker_id: id, by: 'test' });
    const good = fs.readFileSync(settingsFile(sb, id));
    plant(sb, id);
    await assert.rejects(m.resume({ worker_id: id, by: 'test' }), (e) => e.code === 'E_SETTINGS_MISMATCH');
    assert.equal(m._worker(id).paused, null, 'the refused relaunch cleared the park facts');
    assert.equal(m._worker(id).parkRequested, null);
    fs.writeFileSync(settingsFile(sb, id), good);
    await m.restart({ worker_id: id, first_turn_timeout_ms: 45000 }); // not E_PAUSED
    assert.equal(core.currentWorker(id).state, 'running');
    assert.ok(alive(m._worker(id).pid));
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('adopt: a second manager restarting a worker whose settings.json was edited regenerates it from the record', async () => {
  const edit = (st) => ({ ...st, autoMemoryEnabled: true, autoMemoryDirectory: 'C:/elsewhere' });
  {
    const sb = sandbox(); const core = createFakeCore(); const first = mgr(sb, core); let second = null;
    try {
      await first.spawn(spawnOpts(sb, 'w-plant'));
      await first.stop({ worker_id: 'w-plant', mode: 'kill', timeout_ms: 8000 });
      const planted = edit(settingsOf(sb, 'w-plant'));
      fs.writeFileSync(settingsFile(sb, 'w-plant'), typeof planted === 'string' ? planted : JSON.stringify(planted));
      second = mgr(sb, core);
      const r = await second.restart({ worker_id: 'w-plant', first_turn_timeout_ms: 45000 });
      assert.match(r.surface.tools_hash, /^[0-9a-f]{64}$/);
      const now = settingsOf(sb, 'w-plant');
      assert.equal(now.autoMemoryEnabled, false, 'regenerated from the record');
      assert.equal('autoMemoryDirectory' in now, false);
    } finally { if (second) await second.shutdown().catch(() => {}); await first.shutdown().catch(() => {}); cleanup(sb.d); }
  }
});

test('adopt: a second manager stops a live worker whose settings.json was edited, and the pid goes', async () => {
  const sb = sandbox(); const core = createFakeCore(); const first = mgr(sb, core); let second = null;
  try {
    const row = await spawnLanded(first, core, spawnOpts(sb, 'w-stop'));
    plant(sb, 'w-stop');
    second = mgr(sb, core);
    assert.ok(alive(row.pid));
    const rowId = await G.identify(row.pid);
    await second.stop({ worker_id: 'w-stop', mode: 'graceful', timeout_ms: 8000 });
    assert.ok(await G.waitGone(rowId, { deadlineMs: 5000, intervalMs: 50 }), 'a stop always goes through');
    assert.notEqual(core.currentWorker('w-stop').death_established_by, 'settings_mismatch', 'a stop is not rewritten as a mismatch death');
  } finally { if (second) await second.shutdown().catch(() => {}); await first.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('spawn: a failure while the worker files are written leaves no record and no directory, and a retry with the same id works', async () => {
  const sb = sandbox(); const core = createFakeCore(); const id = 'w-wfail';
  const us = path.join(sb.d, 'user-settings.json');
  fs.writeFileSync(us, '{ not json'); // an unparseable user settings file fails the launch inside the file write
  const m = mgr(sb, core, us);
  try {
    await assert.rejects(m.spawn(spawnOpts(sb, id)), (e) => e.code === 'E_ARGS');
    assert.ok(!m._worker(id), 'the record was dropped');
    assert.equal(fs.existsSync(L.workerDir(sb.data, id)), false, 'the directory this spawn created is removed');
    assert.deepStrictEqual(core.rowsFor(id), []);
    fs.writeFileSync(us, '{}');
    const row = await m.spawn(spawnOpts(sb, id));
    assert.equal(row.state, 'running');
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('spawn: a failed file write does not remove a worker directory that existed before the spawn', async () => {
  const sb = sandbox(); const core = createFakeCore(); const id = 'w-keep';
  const us = path.join(sb.d, 'user-settings.json'); fs.writeFileSync(us, '{ not json');
  const m = mgr(sb, core, us);
  try {
    fs.mkdirSync(L.workerDir(sb.data, id), { recursive: true }); fs.writeFileSync(path.join(L.workerDir(sb.data, id), 'keep.txt'), 'k');
    await assert.rejects(m.spawn(spawnOpts(sb, id)), (e) => e.code === 'E_ARGS');
    assert.equal(fs.existsSync(path.join(L.workerDir(sb.data, id), 'keep.txt')), true);
    assert.ok(!m._worker(id), 'the record was dropped');
  } finally { await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

test('spawn: a failed file write waits for the worker\'s base-sha lookup, so shutdown never leaves that git child behind', async () => {
  const sb = sandbox(); const core = createFakeCore(); const id = 'w-lookup';
  const us = path.join(sb.d, 'user-settings.json'); fs.writeFileSync(us, '{ not json');
  const m = mgr(sb, core, us);
  const HL = require('../../src/run/head-lookup.cjs'); const real = HL.lookupSha;
  let release; const gate = new Promise((res) => { release = res; });
  let started = false;
  HL.lookupSha = () => { started = true; return gate.then(() => ({ sha: null, reason: 'stalled' })); };
  try {
    let settled = false;
    const p = m.spawn(spawnOpts(sb, id)).then(() => { settled = 'resolved'; }, (e) => { settled = e.code; });
    for (let i = 0; i < 50 && !started; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(started, 'the lookup began with the record');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(settled, false, 'the failed spawn is still waiting on the lookup');
    release();
    await p;
    assert.equal(settled, 'E_ARGS');
    assert.ok(!m._worker(id), 'the record is dropped once the lookup is done');
    assert.equal(fs.existsSync(L.workerDir(sb.data, id)), false);
  } finally { HL.lookupSha = real; release(); await m.shutdown().catch(() => {}); cleanup(sb.d); }
});

// One relaunch owns the window, so the second message is refused E_BUSY (before, E_SUBSTRATE from the launch slot).
test('message: two concurrent messages to an idle codex worker start one process and refuse the other E_BUSY', async () => {
  const sb = sandbox(); const core = createFakeCore(); const m = mgr(sb, core);
  try {
    await m.spawn({ substrate: 'codex', worktree: sb.worktree, prompt: 'one', worker_id: 'w-cx' });
    await m._waitTurn('w-cx', 8000);
    for (let i = 0; i < 100 && alive(m._worker('w-cx').pid); i++) await new Promise((r) => setTimeout(r, 50)); // idle: the turn's process is gone
    process.env.FAKE_CODEX_TURN_MS = '3000';
    const before = m._worker('w-cx').launches;
    const r = await Promise.allSettled([m.message({ worker_id: 'w-cx', text: 'a' }), m.message({ worker_id: 'w-cx', text: 'b' })]);
    assert.equal(m._worker('w-cx').launches, before + 1, 'one launch');
    assert.deepStrictEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(r.find((x) => x.status === 'rejected').reason.code, 'E_BUSY');
  } finally { delete process.env.FAKE_CODEX_TURN_MS; await m.shutdown().catch(() => {}); cleanup(sb.d); }
});
