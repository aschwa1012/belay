'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// launch-pause-scope.test.cjs â€” a pause that lands while a spawn or a restart is still starting is held and refuses that launch. The
// refusal must name the pause that caused it: the run's (the run row is paused) or the worker's own (the run is not paused), and the
// remedy it names must be accepted afterwards. The caller is the operator, so the core's own paused-run check does not answer first and
// the held pause is the only thing that refuses. Every seam is a deferred on a core call (no sleeps for correctness).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const P = require('../../src/run/process.cjs');
const { cleanup } = require('../core/helpers.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/'); // the fake executable, never a real Claude Code
const fwd = (p) => p.replace(/\\/g, '/');

function rig() {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pause-scope-'));
  const data = fwd(path.join(sb, 'data'));
  const worktree = fwd(path.join(sb, 'wt'));
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore();
  const runRow = { id: 'run-fake', paused_at: null, paused_by: null, pause_parks: null };
  core.caller = { role: 'operator', pid: 1 };
  core.run = {
    assertNotPaused: async () => ({ paused: false }),
    get: async () => ({ run: { ...runRow } }),
    setPaused: async ({ paused, at, by }) => { runRow.paused_at = paused ? at : null; runRow.paused_by = by; return { run: { ...runRow } }; },
  };
  const list = core.worker.list;
  core.worker.list = async () => { const r = await list(); return { workers: r.workers.map((x) => ({ ...x, pid_alive: x.pid ? P.pidAlive(x.pid) : false })) }; };
  const m = createRunManager({ core, dataDir: data, runId: 'run-fake', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  return { sb, worktree, core, runRow, m, done: async () => { await m.shutdown(); cleanup(sb); } };
}

// The pause the case gives: 'run' writes the run row paused, then holds the worker's pause as a run pause does (through the worker's
// own pause call); 'worker' pauses only the worker. Returns once the worker holds it (the real event: `pauseOnLaunch` appears).
async function givePause(r, scope, id) {
  if (scope === 'run') await r.core.run.setPaused({ paused: true, at: Date.now(), by: 'operator:1' });
  const pending = r.m.pause({ worker_id: id, by: 'operator:1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  const deadline = Date.now() + 5000; // bounded: a regression that stops the pause being held fails here instead of spinning
  while (!(r.m._worker(id) && r.m._worker(id).pauseOnLaunch)) {
    if (Date.now() > deadline) assert.fail(`waited 5 s for worker ${id} to hold the ${scope} pause for its launch (pauseOnLaunch on its record)`);
    await new Promise((res) => setImmediate(res));
  }
  return { pending }; // wrapped: an async function returning the bare promise would wait for the pause, which waits for the launch
}

// Hold a spawn at its pidless row, give the pause, let the launch go; resolve with the spawn's and the pause's outcomes.
async function refusedSpawn(r, scope) {
  let release; const gate = new Promise((res) => { release = res; });
  let entered; const stalled = new Promise((res) => { entered = res; });
  const write = r.core.worker.write; let first = true;
  r.core.worker.write = async (row) => { const out = await write(row); if (first && row.state === 'starting' && row.pid == null) { first = false; entered(); await gate; } return out; };
  const sp = r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'go', worker_id: 'w1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  await stalled;
  const { pending } = await givePause(r, scope, 'w1');
  release();
  return { out: await sp, pause: await pending };
}

// A live worker, its restart held at the stop's row, the pause given, the restart let go.
async function refusedRestart(r, scope) {
  await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'go', worker_id: 'w1', task_id: 't1' });
  let release; const gate = new Promise((res) => { release = res; });
  let entered; const stalled = new Promise((res) => { entered = res; });
  const write = r.core.worker.write; let armed = true;
  r.core.worker.write = async (row) => { if (armed && row.state === 'stopping') { armed = false; entered(); await gate; } return write(row); };
  const rs = r.m.restart({ worker_id: 'w1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  await stalled;
  const { pending } = await givePause(r, scope, 'w1');
  release();
  return { out: await rs, pause: await pending };
}

test('a run pause refusing a spawn: the text names the run, and the named remedy (spawn again, new id, after the resume) is accepted', async () => {
  const r = rig();
  try {
    const { out, pause } = await refusedSpawn(r, 'run');
    assert.strictEqual(out.err && out.err.code, 'E_PAUSED', JSON.stringify(out));
    assert.match(out.err.message, /^run run-fake is paused \(operator:1\), and a paused run starts no new work/);
    assert.match(out.err.message, /spawn the task again with a NEW worker id/);
    assert.strictEqual(out.err.detail.pause_scope, 'run');
    assert.strictEqual(pause.err.code, 'E_PAUSED');
    assert.match(pause.err.message, /refused because the run is paused/);
    await r.core.run.setPaused({ paused: false }); // the run resume
    const again = await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'go', worker_id: 'w2' });
    assert.ok(again.id === 'w2' && r.core.currentWorker('w2').state === 'running', again.id);
  } finally { await r.done(); }
});

test('a worker pause refusing a spawn: the text names the worker, not the run, and a spawn again with a new id is accepted at once', async () => {
  const r = rig();
  try {
    const { out, pause } = await refusedSpawn(r, 'worker');
    assert.strictEqual(out.err && out.err.code, 'E_PAUSED', JSON.stringify(out));
    assert.match(out.err.message, /^worker w1 was paused \(operator:1\) while its launch was in flight, and no new process was started; the run is not paused/);
    assert.doesNotMatch(out.err.message, /run run-fake is paused|after the resume/);
    assert.match(out.err.message, /spawn the task again with a NEW worker id/);
    assert.strictEqual(out.err.detail.pause_scope, 'worker');
    assert.strictEqual(out.err.detail.paused_by, 'operator:1');
    assert.strictEqual(pause.err.code, 'E_PAUSED');
    assert.match(pause.err.message, /refused because the worker was paused/);
    assert.strictEqual(r.runRow.paused_at, null, 'the run was never paused');
    const again = await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'go', worker_id: 'w2' }); // no resume of any kind first
    assert.ok(again.id === 'w2' && r.core.currentWorker('w2').state === 'running', again.id);
  } finally { await r.done(); }
});

test('a run pause refusing a restart: the text names the run and says restart after the resume; that restart is accepted', async () => {
  const r = rig();
  try {
    const { out, pause } = await refusedRestart(r, 'run');
    assert.strictEqual(out.err && out.err.code, 'E_PAUSED', JSON.stringify(out));
    assert.match(out.err.message, /^run run-fake is paused \(operator:1\), and a paused run starts no new work/);
    assert.match(out.err.message, /not parked, so a run resume will not bring it back: restart it after the resume/);
    assert.strictEqual(out.err.detail.pause_scope, 'run');
    assert.strictEqual(pause.err.code, 'E_PAUSED');
    assert.strictEqual(r.core.currentWorker('w1').state, 'dead');
    await r.core.run.setPaused({ paused: false }); // the run resume
    const again = await r.m.restart({ worker_id: 'w1' });
    assert.ok(again.new_pid, 'a new process was started');
    assert.strictEqual(r.core.currentWorker('w1').state, 'running');
  } finally { await r.done(); }
});

test('a worker pause refusing a restart: the text names the worker, not the run, and restarting it again is accepted at once', async () => {
  const r = rig();
  try {
    const { out, pause } = await refusedRestart(r, 'worker');
    assert.strictEqual(out.err && out.err.code, 'E_PAUSED', JSON.stringify(out));
    assert.match(out.err.message, /^worker w1 was paused \(operator:1\) while its restart was in flight, and no new process was started; the run is not paused/);
    assert.match(out.err.message, /not parked or paused, so there is nothing to resume: restart it again/);
    assert.doesNotMatch(out.err.message, /run run-fake is paused|after the resume|a run resume/);
    assert.strictEqual(out.err.detail.pause_scope, 'worker');
    assert.strictEqual(out.err.detail.launched, false);
    assert.strictEqual(pause.err.code, 'E_PAUSED');
    assert.match(pause.err.message, /refused because the worker was paused/);
    assert.strictEqual(r.runRow.paused_at, null, 'the run was never paused');
    assert.strictEqual(r.core.currentWorker('w1').state, 'dead');
    assert.ok(!r.m._worker('w1').paused, 'the pause was not kept on the record');
    const again = await r.m.restart({ worker_id: 'w1' }); // no resume of any kind first
    assert.ok(again.new_pid, 'a new process was started');
    assert.strictEqual(r.core.currentWorker('w1').state, 'running');
  } finally { await r.done(); }
});
