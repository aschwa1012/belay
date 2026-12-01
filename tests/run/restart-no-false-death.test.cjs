'use strict';
require('../helpers/tmp.cjs');
// A restart whose resume fails is replaced by a fresh conversation, and the failed process is deliberately not written dead (exit.cjs,
// resume-fallback.cjs). The creation-time restatement (write-row.cjs) used to write it dead anyway, because it re-wrote the record's
// settled state without asking whether any row had said it yet. The orchestrator then got a death wake for a worker that carried on.
// Both routes are driven here with seams, no sleeps: a replacement that waits for the failed life's read and restatement, and a read that
// never lists the pid, so the restatement is forced from the failed process's exit handler.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');
const { restatePidCreated, restateBase } = require('../../src/run/write-row.cjs');
const P = require('../../src/run/process.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => p.replace(/\\/g, '/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));

async function rig(t, runId) {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-no-false-death-')));
  const worktree = fwd(path.join(data, 'wt'));
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore({ runId, resumeLineText: 'LINE' });
  const m = createRunManager({ core, dataDir: data, runId, paths: { claudeExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const rows = [];
  const write = core.worker.write.bind(core.worker);
  core.worker.write = async (row) => {
    const out = await write(row);
    if (row.id === 'w1' && out && Number.isInteger(out.seq)) rows.push(out);
    return out;
  };
  t.after(async () => { delete process.env.FAKE_FAIL_RESUME; await m.shutdown().catch(() => {}); cleanup(data); });
  return { m, core, worktree, rows, runId };
}

// The death events a publisher would derive, feeding every row on its own (the most sensitive publisher: one poll per row).
function deaths(rows, runId) {
  let prev = null; const out = [];
  for (const r of rows) {
    const d = diffWorkers({ prev, rows: [r], runId, nowMs: Date.now(), graceMs: 1e9, sinceAt: 0 });
    prev = d.next;
    for (const e of d.events) if (e.event === 'death') out.push(e);
  }
  return out;
}

function assertNoDeath(rows, runId, r, w) {
  assert.strictEqual(r.branch, 'replace', 'the failed resume was replaced by a fresh conversation');
  assert.ok(rows.length >= 3, 'rows were written');
  assert.deepStrictEqual(rows.filter((x) => x.state === 'dead').map((x) => x.seq), [], 'no row of the worker ever reads dead');
  assert.deepStrictEqual(deaths(rows, runId), [], 'no death wake');
  assert.notStrictEqual(w.state, 'dead');
}

test('a slow replacement does not let the failed life be restated as dead', async (t) => {
  const { m, core, worktree, rows, runId } = await rig(t, 'run-nfd-slow');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1' });
  await m._waitTurn('w1', 60000);
  const w = m._worker('w1');
  process.env.FAKE_FAIL_RESUME = '1';
  const real = core.continuity.resumeDoc.bind(core.continuity);
  let held = null;
  core.continuity.resumeDoc = async (a) => { // the replacement's pre-launch work: the failed life's read and its restatement land first
    held = { settledState: w.settledState, state: w.state };
    await w.pidCreatedPromise; await w.queue; await w.queue;
    return real(a);
  };
  const r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 60000 });
  await w.queue;
  assert.ok(held, 'the seam ran: the replacement waited for the failed life');
  assert.strictEqual(held.settledState, 'dead', 'the failed process was settled dead and held back');
  assert.strictEqual(held.state, 'starting', 'and no row had said so');
  assertNoDeath(rows, runId, r, w);
});

test('a read that never lists the pid does not let the forced restatement write the failed life dead', async (t) => {
  const { m, worktree, rows, runId } = await rig(t, 'run-nfd-pending');
  await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1' });
  await m._waitTurn('w1', 60000);
  const w = m._worker('w1');
  process.env.FAKE_FAIL_RESUME = '1';
  const realCreated = P.createdOf;
  P.createdOf = async () => null; // the snapshot did not list the process while it was alive
  t.after(() => { P.createdOf = realCreated; });
  const r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 60000 });
  P.createdOf = realCreated;
  await w.queue;
  assertNoDeath(rows, runId, r, w);
});

// The other side: the resume comes up, the worker really dies right after its running row, and the restatement is left ON. The exit handler
// writes the death (nothing holds it back once the process has been ready), so the restatement rule must not hide it: one dead row, one wake.
for (const route of ['read', 'pending']) {
  test(`a resumed worker that really dies after ready is still written dead once, restatement on (creation-time read: ${route})`, async (t) => {
    const { m, core, worktree, rows, runId } = await rig(t, `run-nfd-real-${route}`);
    await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1' });
    await m._waitTurn('w1', 60000);
    const w = m._worker('w1');
    const launches = w.launches;
    const realCreated = P.createdOf;
    if (route === 'pending') P.createdOf = async () => null;
    t.after(() => { P.createdOf = realCreated; });
    let killed = null;
    const write = core.worker.write;
    core.worker.write = async (row) => {
      const out = await write(row);
      if (row.id === 'w1' && row.state === 'running' && w.launches > launches && killed == null) {
        killed = row.pid; const c = w.child;
        await new Promise((res) => { c.once('exit', () => res()); c.kill(); });
      }
      return out;
    };
    const r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 60000 });
    assert.strictEqual(r.branch, 'resume', 'the resume came up');
    assert.ok(killed != null, 'the process was ended right after its running row');
    let q; do { q = w.queue; await q; } while (w.queue !== q);
    if (w.pidCreatedPromise) await w.pidCreatedPromise.catch(() => {});
    do { q = w.queue; await q; } while (w.queue !== q);
    assert.strictEqual(core.currentWorker('w1').state, 'dead', 'the row reads dead');
    // The exit handler writes the death; a creation-time restatement that lands after it restates that same death with the read's facts
    // (restate-pid-gone.test.cjs), so a second row of the same life is allowed. One death, whatever the row count.
    const dead = rows.filter((x) => x.state === 'dead');
    assert.ok(dead.length >= 1 && dead.length <= 2, `the death is written (dead rows: ${dead.length})`);
    assert.ok(dead.every((x) => x.pid === killed), 'every dead row names the process that died');
    assert.strictEqual(deaths(rows, runId).length, 1, 'one death wake');
  });
}

function record(o) {
  return { state: 'starting', pid: process.pid, settled: true, settledState: 'dead', pidCreated: 123, pidCreatedError: null, lastRowHadPidCreated: false,
    baseSha: 'abc', baseError: null, lastRowHadBase: false, launches: 1, queue: Promise.resolve(), lastError: null, ...o };
}
async function restated(fn, o) {
  const writes = []; const w = record(o);
  fn(w, { writeRow: async (_w, state) => { writes.push(state); } });
  await w.queue;
  return writes;
}

for (const [name, fn] of [['restatePidCreated', (w, ctx) => restatePidCreated(w, ctx, true)], ['restateBase', restateBase]]) {
  test(`${name}: a terminal state no row has said yet is not said by a restatement`, async () => {
    assert.deepStrictEqual(await restated(fn, {}), [], 'settled dead, last row starting: nothing is written');
    assert.deepStrictEqual(await restated(fn, { state: 'dead' }), ['dead'], 'a death that was written is restated as before');
    assert.deepStrictEqual(await restated(fn, { settledState: null, state: 'dead' }), ['dead'], 'a settled exit with no held state is restated as before');
    assert.deepStrictEqual(await restated(fn, { settled: false, settledState: null }), ['starting'], 'a live process is restated as before');
  });
}
