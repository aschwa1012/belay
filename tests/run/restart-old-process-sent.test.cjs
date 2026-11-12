'use strict';
require('../helpers/tmp.cjs');
// A kill that was SENT but whose child never ends is not a stop. The restart is refused, and the refused stop leaves the row as it was: the
// prior state, no stop request on the record, no stopper recorded. After the operator ends the old process, a second restart leaves exactly
// one live process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const PI = require('../../src/run/pid-identity.cjs');
const P = require('../../src/run/process.cjs');

const FAKE_CLAUDE = path.join(__dirname, 'fakes', 'fake-claude.cjs');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs');
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json');

for (const substrate of ['claude-code', 'codex']) {
  test(`${substrate}: a kill sent that never ends the child refuses the restart and leaves the row truthful`, { timeout: 120000 }, async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-ros-'));
    const wt = path.join(d, 'wt'); fs.mkdirSync(wt, { recursive: true });
    const data = d.replace(/\\/g, '/');
    const core = createFakeCore();
    const saved = { killWorker: PI.killWorker, gracefulStop: P.gracefulStop, spawnWorker: P.spawnWorker };
    if (substrate === 'codex') process.env.FAKE_CODEX_GATE_FILE = `${data}/codex-turn.gate`; else process.env.FAKE_IGNORE_STDIN_END = '1';
    const m = createRunManager({ core, dataDir: data, runId: 'run-ros', paths: { claudeExe: FAKE_CLAUDE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
    const children = [];
    try {
      await m.spawn({ substrate, worktree: wt.replace(/\\/g, '/'), prompt: 'one', worker_id: 'w1' });
      const old = m._worker('w1').child; children.push(old);
      const stateBefore = core.currentWorker('w1').state;
      const spawned = [];
      P.spawnWorker = (o) => { const c = saved.spawnWorker(o); spawned.push(c); children.push(c); return c; };
      PI.killWorker = async () => ({ tree: { ok: true, terminated: 1, ms: 1 }, pidKill: { signalled: true, error: null }, identity: { via: 'handle' }, refused: null }); // sent; nothing dies
      P.gracefulStop = async () => ({ graceful: false, ms: 0 });
      let err = null;
      try { await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 3000 }); } catch (e) { err = e; }
      assert.ok(err && err.code === 'E_PRECONDITION', `refused: ${err && err.message}`);
      assert.strictEqual(spawned.length, 0, 'no second process');
      const w = m._worker('w1');
      assert.strictEqual(w.stopRequested, false, 'no stop is claimed to be under way');
      assert.notStrictEqual(w.stoppedBy, 'restart', 'a later natural death is not written stopped by restart');
      assert.strictEqual(core.currentWorker('w1').state, stateBefore, 'the row reads its prior state, not stopping');
      // the operator ends the old process (its handle stands in for `belay worker kill`), then restarts
      PI.killWorker = saved.killWorker; P.gracefulStop = saved.gracefulStop;
      const gone = new Promise((res) => (old.exitCode !== null || old.signalCode !== null ? res() : old.once('exit', res)));
      old.kill(); await gone; await w.queue;
      const rec = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 3000 });
      const alive = children.filter((c) => c.exitCode === null && c.signalCode === null).map((c) => c.pid);
      assert.deepStrictEqual(alive, [rec.new_pid], 'exactly the new process is alive');
    } finally {
      PI.killWorker = saved.killWorker; P.gracefulStop = saved.gracefulStop; P.spawnWorker = saved.spawnWorker;
      delete process.env.FAKE_CODEX_GATE_FILE; delete process.env.FAKE_IGNORE_STDIN_END;
      for (const c of children) { try { if (c.exitCode === null) c.kill(); } catch { /* gone */ } }
      await m.shutdown(); cleanup(data);
    }
  });
}
