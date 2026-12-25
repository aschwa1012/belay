'use strict';
require('../helpers/tmp.cjs');
// restart-paused-interactive.test.cjs — a restart is refused in any paused run. An interactive run does not gate the orchestrator's
// spawns (gateOnPause false: the orchestrator is the user's own session), but a restart that met a paused run used to bring the worker
// back inside the pause. Now both restart checks read the run row whatever gateOnPause says: before anything is stopped (the worker is
// untouched) and again before the relaunch (a pause that landed during the stop: E_PAUSED, no process, a dead row, not parked). A plain
// spawn in a paused interactive run is unchanged. A real core over a real store, the fake executable only.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { openCore } = require('../../src/core/index.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const { viewed } = require('../../src/mcp/views.cjs');
const P = require('../../src/run/process.cjs');
const { sandbox, callerFor, cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/'); // the fake executable, never a real Claude Code
const RUN = 'restart-paused-run';

async function rig(gateOnPause) {
  const dir = sandbox();
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false, ownerOpts: { gateOnPause } });
  const worktree = `${dir}/wt`; fs.mkdirSync(worktree, { recursive: true });
  await core.run.attach({ adapter_pid: process.pid });
  const h = core.harness();
  const hook = { onWrite: null };
  const view = { ...h, worker: { ...h.worker, write: async (row) => { if (hook.onWrite) { const f = hook.onWrite; if (await f(row)) hook.onWrite = null; } return h.worker.write(row); } } };
  const m = createRunManager({ core: view, dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json').replace(/\\/g, '/') } });
  const done = async () => { try { await m.shutdown(); } catch { /* best effort */ } try { await core.shutdownOwner(); } catch { /* best effort */ } await core.close(); cleanup(dir); };
  return { dir, core, m, worktree, hook, done };
}

const spawn = (r, id) => r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'go', worker_id: id });
const state = async (r, id) => (await r.core.worker.get({ worker_id: id })).state;

for (const gateOnPause of [false, true]) {
  test(`a restart asked of a paused run is refused before anything is stopped (gateOnPause ${gateOnPause}); after the resume it is accepted`, async () => {
    const r = await rig(gateOnPause);
    try {
      const first = await spawn(r, 'w1');
      await r.core.run.setPaused({ paused: true });
      await assert.rejects(r.m.restart({ worker_id: 'w1' }), (e) => {
        assert.strictEqual(e.code, 'E_PAUSED');
        assert.match(e.message, new RegExp(`^run ${RUN} is paused \\(orchestrator\\), and a paused run restarts no worker: wait for the operator's resume`));
        return true;
      });
      assert.strictEqual(await state(r, 'w1'), 'running', 'the worker was not touched');
      assert.ok(P.pidAlive(first.pid), 'the old process still runs');
      await r.core.run.setPaused({ paused: false }); // the resume the text names
      const again = await r.m.restart({ worker_id: 'w1' });
      assert.ok(again.new_pid && again.new_pid !== first.pid, 'a new process was started');
      assert.strictEqual(await state(r, 'w1'), 'running');
    } finally { await r.done(); }
  });

  test(`a run pause that lands while a restart is stopping refuses the relaunch (gateOnPause ${gateOnPause}): E_PAUSED, no process, a dead row, not parked; after the resume a restart is accepted`, async () => {
    const r = await rig(gateOnPause);
    try {
      const first = await spawn(r, 'w1');
      let stalled; const atStop = new Promise((res) => { stalled = res; });
      let release; const gate = new Promise((res) => { release = res; });
      r.hook.onWrite = async (row) => { if (row.state !== 'stopping') return false; stalled(); await gate; return true; };
      const rs = r.m.restart({ worker_id: 'w1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
      await atStop;
      await r.core.run.setPaused({ paused: true }); // the pause lands with the worker `stopping`: the run pause lists no row for it
      release();
      const out = await rs;
      assert.strictEqual(out.err && out.err.code, 'E_PAUSED', JSON.stringify(out));
      assert.match(out.err.message, new RegExp(`^run ${RUN} is paused \\(orchestrator\\), and a paused run restarts no worker`));
      assert.match(out.err.message, /not parked, so a run resume will not bring it back: restart it after the resume/);
      assert.strictEqual(out.err.detail.pause_scope, 'run');
      assert.strictEqual(out.err.detail.launched, false);
      assert.strictEqual(out.err.detail.old_pid, first.pid);
      assert.strictEqual(await state(r, 'w1'), 'dead');
      assert.ok(!r.m._worker('w1').paused, 'the worker is not parked');
      assert.strictEqual(P.pidAlive(first.pid), false, 'the old process ended and no new one started');
      await r.core.run.setPaused({ paused: false }); // the run resume the text names
      const again = await r.m.restart({ worker_id: 'w1' });
      assert.ok(again.new_pid && again.new_pid !== first.pid, 'a new process was started');
      assert.strictEqual(await state(r, 'w1'), 'running');
    } finally { await r.done(); }
  });
}

test('while an interactive run is paused, the answers of task_create, worker_spawn on a task and status say so; after the resume none does', async () => {
  const r = await rig(false);
  try {
    const C = createCompose({ callCore: (m, a) => m.split('.').reduce((o, k) => o[k], r.core)(a), manager: () => r.m, openManager: async () => r.m, dataDir: r.dir, runId: RUN });
    const create = (args) => viewed('task_create', args, (a) => C.create(a));
    const status = () => viewed('status', {}, () => r.core.status.get({}));
    const said = new RegExp(`^run ${RUN} is paused by operator:7: .*belay resume ${RUN}`);
    await r.core.run.setPaused({ paused: true, by: 'operator:7' });
    const first = await create({ id: 'a', spec: 'a', acceptance: { files_within_owned: true } });
    const batch = await create({ tasks: [{ id: 'b', spec: 'b', depends_on: ['a'] }] });
    const spawned = await C.spawn({ substrate: 'claude-code', worktree: r.worktree, task_id: 'a', worker_id: 'wa' });
    for (const answer of [first, batch, spawned, await status()]) assert.match(String(answer.run_paused), said);
    await r.core.run.setPaused({ paused: true, by: 'operator:7 [budget (run, $9.50 of $10.00 reported)]' });
    assert.match((await status()).run_paused, /with a higher limit or --over-budget/, 'the bare command is refused while the limit is reached');
    await r.core.run.setPaused({ paused: false });
    for (const answer of [await create({ id: 'c', spec: 'c' }), await status()]) assert.ok(!('run_paused' in answer));
  } finally { await r.done(); }
});

test('a plain spawn in a paused interactive run is not gated, as before', async () => {
  const r = await rig(false);
  try {
    await r.core.run.setPaused({ paused: true });
    const w = await spawn(r, 'w2');
    assert.strictEqual(w.id, 'w2');
    assert.strictEqual(await state(r, 'w2'), 'running');
  } finally { await r.done(); }
});
