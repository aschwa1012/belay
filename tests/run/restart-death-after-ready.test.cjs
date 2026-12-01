'use strict';
require('../helpers/tmp.cjs');
// restart-death-after-ready.test.cjs — a restart resumes the worker's session, and while that attempt is under way a failed resume's death is held back (the
// worker may be relaunched on a fresh conversation). Once the resumed process has become ready no fallback can follow, so its death is an ordinary death: the
// exit handler writes it at once. It must not wait for a later restatement of the row (write-row.cjs restatePidCreated), which is switched off here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');
const P = require('../../src/run/process.cjs');
const WR = require('../../src/run/write-row.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => p.replace(/\\/g, '/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));

const exitOf = (child) => new Promise((res) => { if (child.exitCode != null || child.signalCode != null) return res(); child.once('exit', () => res()); });
// Waits until the record's write queue has stopped growing: a row written by the exit handler queues behind the write that triggered the death.
async function drained(w) { let q; do { q = w.queue; await q; } while (w.queue !== q); }

function deathWakes(rows, runId) {
  let prev = null; let n = 0;
  for (const r of rows) {
    const d = diffWorkers({ prev, rows: [r], runId, nowMs: Date.now(), graceMs: 1e9, sinceAt: 0 });
    prev = d.next;
    n += d.events.filter((e) => e.event === 'death').length;
  }
  return n;
}

// `route`: 'read' leaves the creation-time read as it is; 'pending' makes it find nothing, so the worker's exit is what ends the pending read (pid-identity.cjs).
// `when`: 'after' ends the process once its running row is written; 'before' ends it after ready but before that row lands, so the start fails
// (manager.cjs, failNoReady) and the failed-start path must not write the dead row a second time.
for (const [route, when] of [['read', 'after'], ['pending', 'after'], ['read', 'before'], ['pending', 'before']]) {
  test(`a resumed worker that dies ${when === 'after' ? 'right after' : 'after ready and before'} its running row is written dead once, by the exit handler alone (creation-time read: ${route})`, async (t) => {
    const runId = `run-dar-${when}-${route}`;
    const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-death-ready-')));
    const worktree = fwd(path.join(data, 'wt'));
    fs.mkdirSync(worktree, { recursive: true });
    const core = createFakeCore({ runId, resumeLineText: 'LINE' });
    const m = createRunManager({ core, dataDir: data, runId, paths: { claudeExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    const rows = [];
    const write = core.worker.write.bind(core.worker);
    const realCreatedOf = P.createdOf;
    const realRestate = WR.restatePidCreated;
    t.after(async () => { P.createdOf = realCreatedOf; WR.restatePidCreated = realRestate; await m.shutdown().catch(() => {}); cleanup(data); });

    await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1' });
    await m._waitTurn('w1', 60000);
    const w = m._worker('w1');
    const launches = w.launches;

    // The restatement is the accident that used to record this death: no creation-time read may write a row here.
    WR.restatePidCreated = () => {};
    if (route === 'pending') P.createdOf = async () => null;

    let killed = null;
    const endIt = async (row) => { killed = row.pid; const c = w.child; c.kill(); await exitOf(c); };
    const isRunning = (row) => row.id === 'w1' && row.state === 'running' && w.launches > launches && killed == null;
    core.worker.write = async (row) => {
      if (when === 'before' && isRunning(row)) await endIt(row);
      const out = await write(row);
      if (row.id === 'w1' && out && Number.isInteger(out.seq)) rows.push(out);
      if (when === 'after' && isRunning(row)) await endIt(row);
      return out;
    };

    if (when === 'after') {
      const r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 60000 });
      assert.strictEqual(r.branch, 'resume', 'the resume came up; no fallback follows');
    } else {
      await assert.rejects(m.restart({ worker_id: 'w1', first_turn_timeout_ms: 60000 }), (e) => e.code === 'E_NO_READY', 'the start fails: the process was gone before its running row');
    }
    assert.ok(killed != null, 'the process was ended around its running row');
    await drained(w);
    if (w.pidCreatedPromise) await w.pidCreatedPromise.catch(() => {});
    await drained(w);

    assert.ok(w.readyAt, 'the resumed process had become ready');
    assert.strictEqual(w.deadDeferred, false, 'its death was not held back');
    const cur = core.currentWorker('w1');
    assert.strictEqual(cur.state, 'dead', `the row reads dead, not running (rows: ${rows.map((x) => `${x.state}:${x.pid}`).join(' ')})`);
    assert.strictEqual(cur.pid, killed);
    assert.strictEqual(rows.filter((x) => x.state === 'dead').length, 1, 'one dead row');
    assert.strictEqual(deathWakes(rows, runId), 1, 'one death wake');
  });
}
