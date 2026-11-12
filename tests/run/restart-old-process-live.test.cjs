'use strict';
require('../helpers/tmp.cjs');
// A restart relaunches only when the old process is known gone. With the kill withheld (the kill function answers "unverifiable", as the
// investigation's fault injection did) the old process stays alive: the restart is refused with a coded error that names the pid and the
// remedy, no second process starts, and the row stays truthful. Claude Code and Codex, the fake executables, no sleeps on a guess.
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
  test(`${substrate}: a restart whose old process was not stopped is refused, and only one process is alive`, async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-rol-'));
    const wt = path.join(d, 'wt'); fs.mkdirSync(wt, { recursive: true });
    const data = d.replace(/\\/g, '/');
    const core = createFakeCore();
    const gate = `${data}/codex-turn.gate`; // never written: the Codex fake's turn stays open, so its process stays alive
    const saved = { killWorker: PI.killWorker, gracefulStop: P.gracefulStop };
    if (substrate === 'codex') process.env.FAKE_CODEX_GATE_FILE = gate;
    else process.env.FAKE_IGNORE_STDIN_END = '1';
    const m = createRunManager({ core, dataDir: data, runId: 'run-rol', paths: { claudeExe: FAKE_CLAUDE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
    let child = null;
    try {
      await m.spawn({ substrate, worktree: wt.replace(/\\/g, '/'), prompt: 'one', worker_id: 'w1' });
      const before = m._worker('w1');
      child = before.child; const oldPid = before.pid;
      assert.ok(child && P.pidAlive(oldPid), 'the worker runs before the restart');
      const spawned = []; const realSpawn = P.spawnWorker;
      P.spawnWorker = (o) => { spawned.push(o); return realSpawn(o); };
      // The kill is withheld: not delivered, and the refusal proves nothing about the process, as in the investigation.
      PI.killWorker = async () => ({ tree: null, pidKill: { signalled: false, error: 'EIDENTITY' }, identity: null, refused: { refused: 'identity', kind: 'unverifiable', detail: 'injected: kill not delivered', manual: `End pid ${oldPid} by hand (belay worker kill w1)` } });
      P.gracefulStop = async () => ({ graceful: false, ms: 0 }); // the close never lands (the Claude fake also ignores it)
      let err = null; let r = null;
      try { r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 3000 }); } catch (e) { err = e; } finally { P.spawnWorker = realSpawn; }
      assert.strictEqual(r, null, `no receipt: ${JSON.stringify(r && { old_pid: r.old_pid, new_pid: r.new_pid })}`);
      assert.ok(err, 'the restart is refused');
      assert.strictEqual(err.code, 'E_PRECONDITION');
      assert.match(err.message, new RegExp(`pid ${oldPid} may still be running`));
      assert.match(err.message, /nothing was launched/);
      assert.match(err.message, /belay worker kill w1/);
      assert.strictEqual(err.detail.old_process_may_be_live, true);
      assert.strictEqual(err.detail.pid, oldPid);
      assert.deepStrictEqual(spawned, [], 'no second process was started');
      assert.ok(P.pidAlive(oldPid), 'the old process is alive');
      const w = m._worker('w1');
      assert.strictEqual(w.pid, oldPid, 'the record still names the old pid');
      const row = core.currentWorker('w1');
      assert.strictEqual(row.pid, oldPid);
      assert.ok(['running', 'idle', 'starting'].includes(row.state), `the row is not a terminal state: ${row.state}`);
    } finally {
      PI.killWorker = saved.killWorker; P.gracefulStop = saved.gracefulStop;
      delete process.env.FAKE_CODEX_GATE_FILE; delete process.env.FAKE_IGNORE_STDIN_END;
      try { if (child) child.kill(); } catch { /* gone */ }
      await m.shutdown(); cleanup(data);
    }
  });
}
