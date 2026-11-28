'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// stop-before-turn-end.test.cjs: a worker hands a task back and a stop is requested before its turn ends. The run manager then does not start the
// hand-back's evaluation, and that must not be silent: one failure record (E_NOT_STARTED, which wakes, for a stop; E_CANCELLED, which does not, for a
// park, restart or resume, whose relaunch evaluates it at its first turn end) and a turn-end wake that does not promise an evaluation that is not
// running. The sequence runs the real run manager with the fake Claude Code finishing its turn when stdin closes (FAKE_FINISH_TURN_ON_END, the real
// binary's order); the decision on its own is unit-tested with the rows the run manager writes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { wakeText } = require('../../src/run/wake.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'stop-before-turn-end-run';
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

async function until(fn, ms = 30000) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// One turn in which the worker (hands back its task when `handBack`), then `stop(m)` is requested before the turn ends; the turn ends inside the stop.
async function stoppedTurn({ handBack = true, stop }) {
  const dir = sandbox();
  const gate = path.join(dir, 'gate').split(path.sep).join('/');
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const saved = { gate: process.env.FAKE_ANSWER_GATE_FILE, fin: process.env.FAKE_FINISH_TURN_ON_END };
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  process.env.FAKE_FINISH_TURN_ON_END = '1';
  let worker = null;
  try {
    await core.run.attach({ adapter_pid: process.pid });
    const task = await core.task.create({ spec: 'do it', acceptance: PASS, files_owned: [] });
    const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
    const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    try {
      await m.spawn({ substrate: 'claude-code', worktree: wt.split(path.sep).join('/'), prompt: 'one', worker_id: 'w1', task_id: task.id });
      const lease = (await core.task.get({ task_id: task.id })).lease;
      if (handBack) {
        worker = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
        await worker.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
      }
      const stopping = stop(m); // requested while the turn is held by the gate
      await until(() => m._worker('w1').stopRequested);
      fs.writeFileSync(gate, 'go'); // the turn ends inside the stop
      await stopping;
      const failures = (await core.memory.events({ run_id: RUN, kinds: ['release_failed'] })).events;
      const seen = new Map();
      const ev = (await RE.enrichWakes(core, RUN, [{ worker_id: 'w1', event: 'turn_end', turn: 1 }], seen))[0];
      const again = await RE.enrichWakes(core, RUN, [], seen); // a later poll: nothing more is said
      const row = await core.task.get({ task_id: task.id });
      const remedy = handBack ? await core.task.evaluate({ task_id: task.id, worktree: wt.split(path.sep).join('/') }) : null; // the call the wake names (a task with no belay worktree of its own is given the folder it ran in)
      return { task, failures, wake: wakeText(ev), again, row, remedy };
    } finally { try { await m.shutdown(); } catch { /* best effort */ } }
  } finally {
    for (const [k, v] of [['FAKE_ANSWER_GATE_FILE', saved.gate], ['FAKE_FINISH_TURN_ON_END', saved.fin]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (worker) await worker.close();
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
}

for (const [name, stop] of [
  ['worker_stop and belay worker stop (a plain graceful stop)', (m) => m.stop({ worker_id: 'w1', mode: 'graceful', by: 'orchestrator' })],
  ['the plan\'s retire stop', (m) => m.stop({ worker_id: 'w1', mode: 'graceful', by: 'retire' })],
]) {
  test(`${name}: a hand-back in a turn that ends inside the stop gets one failure record and a wake that says so`, { timeout: 120000 }, async () => {
    const r = await stoppedTurn({ stop });
    assert.strictEqual(r.failures.length, 1, JSON.stringify(r.failures));
    assert.strictEqual(r.failures[0].code, 'E_NOT_STARTED');
    assert.strictEqual(r.failures[0].task_id, r.task.id);
    assert.ok(/could not be evaluated at release \(E_NOT_STARTED\); call task_evaluate to run it/.test(r.wake), r.wake);
    assert.ok(!/a wake follows/.test(r.wake), `the wake promises no evaluation that is not running: ${r.wake}`);
    assert.deepStrictEqual(r.again, [], 'said once, not on every poll');
    assert.strictEqual(r.row.state, 'released');
    assert.ok(!r.row.results, 'nothing was evaluated');
    assert.strictEqual(r.remedy.state, 'done', 'the call the wake names (task_evaluate) works in that state, on the stopped worker\'s hand-back');
  });
}

test('a worker stopped with no hand-back pending gets no failure record and no evaluation sentence', { timeout: 120000 }, async () => {
  const r = await stoppedTurn({ handBack: false, stop: (m) => m.stop({ worker_id: 'w1', mode: 'graceful', by: 'orchestrator' }) });
  assert.deepStrictEqual(r.failures, []);
  assert.ok(!/evaluat/i.test(r.wake), r.wake);
});

// ---- the decision, with the rows the core writes ----

const T0 = 1700000000000;
const handBack = (over = {}) => ({ id: 'T', run_id: RUN, state: 'released', handoff: { by: 'w1', at: T0, result: {}, lease_id: 'l' }, results: null, ...over });
function note(tasks, w, flags = {}) {
  const rows = [];
  const ctx = { runId: RUN, shutdownFlags: flags, core: { task: { list: async () => ({ tasks }), evaluate: async () => ({}), get: async () => ({ seq: 5 }) }, memory: { recordEvent: async (e) => { rows.push(e); } } } };
  return { rows, run: () => RE.notePending({ id: 'w1', turns: 1, ...w }, ctx) };
}

test('the refusal of a stop is a failure that wakes; a park, restart or resume is a cancel; a hand-back already evaluated or another worker\'s is not touched', async () => {
  const stop = note([handBack()], { stopRequested: true, op: { name: 'stop' } });
  assert.strictEqual(await stop.run(), null);
  assert.deepStrictEqual(stop.rows.map((e) => [e.kind, e.code, e.task_id, e.worker_id]), [['release_failed', 'E_NOT_STARTED', 'T', 'w1']]);
  for (const w of [{ parkRequested: { interruptAt: 1 } }, { op: { name: 'restart' } }, { op: { name: 'resume' } }, { op: { name: 'pause' } }]) {
    const n = note([handBack()], w);
    await n.run();
    assert.deepStrictEqual(n.rows.map((e) => e.code), ['E_CANCELLED'], JSON.stringify(w));
  }
  for (const tasks of [
    [handBack({ state: 'done', results: { trigger: 'release', evaluated_at: T0 + 10 } })],
    [handBack({ handoff: { by: 'w2', at: T0, result: {}, lease_id: 'l' } })],
    [handBack({ handoff: { by: 'w1', at: T0, result: null, lease_id: 'l', stood_down: 'nothing' } })],
    [],
  ]) {
    const n = note(tasks, { stopRequested: true });
    assert.strictEqual(await n.run(), null);
    assert.deepStrictEqual(n.rows, [], 'no hand-back pending: no record');
  }
});

test('one record per hand-back however many turns end under the stop; none once the run manager is closing', async () => {
  const n = note([handBack()], { stopRequested: true });
  const w = { id: 'w1', turns: 1, stopRequested: true };
  const ctx = { runId: RUN, shutdownFlags: {}, core: { task: { list: async () => ({ tasks: [handBack()] }), evaluate: async () => ({}) }, memory: { recordEvent: async (e) => { n.rows.push(e); } } } };
  await RE.notePending(w, ctx); w.turns = 2; await RE.notePending(w, ctx);
  assert.strictEqual(n.rows.length, 1, 'a second turn end under the same stop adds nothing');
  const closing = note([handBack()], { stopRequested: true }, { closing: true });
  await closing.run();
  assert.deepStrictEqual(closing.rows, [], 'a closing run manager writes nothing after shutdown began');
});
