'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// retire-after-handback.test.cjs: belay's close of finished work does not stop a worker whose hand-back no evaluation has read yet. A stop
// requested before the worker's turn ends makes the run manager skip the evaluation and write nothing, so the hand-back would sit released with
// no result. The worker is closed on a later pass, once the result is in; and the wait is bounded, so an evaluation that never comes cannot
// keep a process alive. The decision is unit-tested with the rows the run manager writes; the sequence runs the real run manager with the
// fake Claude Code substrate finishing its turn when its stdin ends (FAKE_FINISH_TURN_ON_END, the real binary's order).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { createRetire } = require('../../src/run/policy-retire.cjs');
const { retireGuard } = require('../../src/mcp/policy-wire.cjs');
const RE = require('../../src/run/release-eval.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'retire-after-handback-run';
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const T0 = 1700000000000;

async function until(fn, ms = 30000) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---- the decision, on rows shaped as the run manager and the core write them ----

const finished = { id: 'X', run_id: RUN, state: 'cancelled', handoff: null, lease: null }; // the work w1 was spawned for: finished
const handBack = (over = {}) => ({ id: 'T', run_id: RUN, state: 'released', handoff: { by: 'w1', at: T0, result: { branch: 'b', head: 'h' }, lease_id: 'l' }, results: null, lease: null, ...over });

function retireWith(tasks, { now = () => T0 + 1000, workers = [{ id: 'w1', state: 'running' }], recordOf = null } = {}) {
  const stopped = [];
  const g = { task: { list: async () => ({ tasks }) }, worker: { list: async () => ({ workers }) } };
  const retire = createRetire({
    spawnedFor: new Map([['w1', 'X']]), retired: new Set(), read: async (fn, field, fb) => { const r = await fn({}); return (r && r[field]) || fb; },
    g, stopWorker: async (id) => { stopped.push(id); }, log: () => {}, errText: (e) => String(e && e.message), runId: RUN, now, recordOf,
  });
  return { retire, stopped, tasks };
}

// The run manager's record of the worker, as the fields the decision reads: an open turn, a turn whose end is being recorded, an evaluation in flight.
const record = (over = {}) => ({ id: 'w1', turnEnded: true, streamTurnOpen: false, turnClosing: false, evaluation: null, ...over });

test('the decision follows the worker\'s records: a slow evaluation past the age bound still holds it, one that failed lets it go at once, the bound is only the fallback', async () => {
  const rows = [finished, handBack()];
  const late = () => T0 + RE.PENDING_MAX_MS + 60000; // an hour of slow checks after the age bound: the evaluation is still queued or running
  const w = record({ evaluation: { done: false, task_ids: ['T'], next: 0, turn: 1 } });
  const slow = retireWith(rows, { now: late, recordOf: () => w });
  await slow.retire(rows);
  assert.deepStrictEqual(slow.stopped, [], 'an evaluation in flight holds the worker whatever the age: a stop would cancel it and wake nothing');
  w.evaluation = null; // the evaluation ended without a result (failed): the records show it, and the worker is not kept for the age bound
  await slow.retire(rows);
  assert.deepStrictEqual(slow.stopped, ['w1'], 'retired on the next pass');
  const failed = retireWith(rows, { now: () => T0 + 1000, recordOf: () => record() });
  await failed.retire(rows);
  assert.deepStrictEqual(failed.stopped, ['w1'], 'a hand-back whose evaluation already ended is not held for 15 minutes');
  const open = record({ turnEnded: false }); // the turn has not ended: its end will start the evaluation
  const mid = retireWith(rows, { now: () => T0 + 1000, recordOf: () => open });
  await mid.retire(rows);
  assert.deepStrictEqual(mid.stopped, [], 'an open turn holds it');
  open.turnEnded = true; open.turnClosing = true; // the turn ended and its end is being recorded: the evaluation has not started yet
  await mid.retire(rows);
  assert.deepStrictEqual(mid.stopped, [], 'the gap between the turn end and the evaluation holds it too');
  // A turn the stream opened ended with a worker-queue write still in flight: the result is parsed (pendingTurnEnd), onTurnEnd has not begun, so neither
  // the open-turn flag nor turnClosing is up. The record reads as in a held write: ended, not mid, no evaluation yet.
  const queued = record({ pendingTurnEnd: { kind: 'turn_end' } });
  const gap = retireWith(rows, { now: () => T0 + 1000, recordOf: () => queued });
  await gap.retire(rows);
  assert.deepStrictEqual(gap.stopped, [], 'a parsed result whose end is not yet recorded holds it');
  queued.pendingTurnEnd = null; // onTurnEnd began: turnClosing takes over (set below), then startRelease clears it and the evaluation is in flight
  await gap.retire(rows);
  assert.deepStrictEqual(gap.stopped, ['w1'], 'nothing owed any more: retired');
  const stuck = retireWith(rows, { now: late, recordOf: () => record({ pendingTurnEnd: { kind: 'turn_end' } }) });
  await stuck.retire(rows);
  assert.deepStrictEqual(stuck.stopped, ['w1'], 'a pendingTurnEnd that never clears (a death, a throw) holds it only until the age bound');
  const never = retireWith(rows, { now: late, recordOf: () => record({ turnEnded: false }) });
  await never.retire(rows);
  assert.deepStrictEqual(never.stopped, ['w1'], 'the fallback: a turn that never resolves holds it no longer than the age bound');
});

// The stop's own op cancels a running evaluation before its guard runs (runOp), so the guard holds the open-turn phases only; a worker whose evaluation
// is running is held by the retire pass's check (the test above). The guard is called on its own here, with the records the op would see.
test('the guard inside the stop reads the same records for the open-turn phases', async () => {
  const h = (tasks) => ({ task: { list: async () => ({ tasks }) } });
  const now = Date.now();
  const old = handBack({ handoff: { by: 'w1', at: now - RE.PENDING_MAX_MS - 60000, result: {}, lease_id: 'l' } });
  await retireGuard(h([old]), record({ turnEnded: false }), 'w1', RUN); // past the age bound: the fallback lets it go
  await assert.rejects(retireGuard(h([handBack({ handoff: { by: 'w1', at: now - 1000, result: {}, lease_id: 'l' } })]), record({ pendingTurnEnd: { kind: 'turn_end' } }), 'w1', RUN), (e) => e.code === 'E_BUSY');
  const fresh = handBack({ handoff: { by: 'w1', at: now - 1000, result: {}, lease_id: 'l' } });
  await retireGuard(h([fresh]), record(), 'w1', RUN); // the evaluation ended: not held
  await assert.rejects(retireGuard(h([fresh]), record({ turnEnded: false }), 'w1', RUN), (e) => e.code === 'E_BUSY');
});

test('a worker with a hand-back no evaluation has read is not stopped, and is on a later pass once the result is in', async () => {
  const rows = [finished, handBack()];
  const { retire, stopped } = retireWith(rows);
  await retire(rows);
  assert.deepStrictEqual(stopped, [], 'the hand-back is unevaluated: the stop would make the run manager skip it');
  rows[1] = handBack({ state: 'done', results: { trigger: 'release', evaluated_at: T0 + 500 } }); // the evaluation landed
  await retire(rows);
  assert.deepStrictEqual(stopped, ['w1'], 'retired on the next pass');
});

test('a worker with no pending hand-back is retired exactly as before: none, an evaluated one, another worker\'s, a stood-down one', async () => {
  for (const rows of [
    [finished],
    [finished, handBack({ state: 'done', results: { trigger: 'release', evaluated_at: T0 + 500 } })],
    [finished, handBack({ handoff: { by: 'w2', at: T0, result: {}, lease_id: 'l' } })],
    [finished, handBack({ handoff: { by: 'w1', at: T0, result: null, lease_id: 'l', stood_down: 'nothing to hand back' } })],
  ]) {
    const { retire, stopped } = retireWith(rows);
    await retire(rows);
    assert.deepStrictEqual(stopped, ['w1'], JSON.stringify(rows.slice(1)));
  }
});

test('the wait is bounded: an evaluation that never comes holds the worker only until the age the run forgets a watched evaluation, then it is retired', async () => {
  const rows = [finished, handBack()];
  let clock = T0 + RE.PENDING_MAX_MS - 1;
  const { retire, stopped } = retireWith(rows, { now: () => clock });
  await retire(rows);
  assert.deepStrictEqual(stopped, [], 'just inside the bound: held');
  clock = T0 + RE.PENDING_MAX_MS;
  await retire(rows);
  assert.deepStrictEqual(stopped, ['w1'], 'at the bound the hold is released and the process is closed: a failed evaluation (reported by its own row and wake), a turn that never ends, or a dead worker cannot keep it');
});

test('the guard inside the stop\'s own op refuses for a fresh hand-back and not for an old one or another worker\'s', async () => {
  const h = (tasks) => ({ task: { list: async () => ({ tasks }) } });
  const now = Date.now();
  await assert.rejects(retireGuard(h([handBack({ handoff: { by: 'w1', at: now - 1000, result: {}, lease_id: 'l' } })]), null, 'w1', RUN), (e) => e.code === 'E_BUSY' && /evaluation has not landed/.test(e.message));
  await retireGuard(h([handBack({ handoff: { by: 'w1', at: now - RE.PENDING_MAX_MS - 1, result: {}, lease_id: 'l' } })]), null, 'w1', RUN);
  await retireGuard(h([handBack({ handoff: { by: 'w2', at: now - 1000, result: {}, lease_id: 'l' } })]), null, 'w1', RUN);
  await retireGuard(h([handBack({ handoff: { by: 'w1', at: now - 1000, result: {}, lease_id: 'l' } })]), null, 'w1'); // no run named: the check is not made
});

// ---- the sequence, with the real run manager ----

test('a retire pass between the hand-back and the end of the turn leaves the worker running, the hand-back is evaluated, and a later pass retires it', { timeout: 120000 }, async () => {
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
    const spawnedFor = await core.task.create({ spec: 'the work the worker was spawned for', acceptance: PASS, files_owned: [] });
    await core.task.cancel({ task_id: spawnedFor.id, reason: 'finished' });
    const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
    const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    try {
      await m.spawn({ substrate: 'claude-code', worktree: wt.split(path.sep).join('/'), prompt: 'one', worker_id: 'w1', task_id: task.id });
      const lease = (await core.task.get({ task_id: task.id })).lease;
      worker = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
      await worker.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h' } }); // handed back; the turn is still held by the gate
      const g = core.harness();
      const stopCalls = [];
      const retire = createRetire({
        spawnedFor: new Map([['w1', spawnedFor.id]]), retired: new Set(), read: async (fn, field, fb) => { const r = await fn({}); return (r && r[field]) || fb; }, g,
        stopWorker: async (id) => { stopCalls.push(id); return m.stop({ worker_id: id, mode: 'graceful', by: 'retire', unless: () => retireGuard(g, m._worker(id), id, RUN) }); },
        log: () => {}, errText: (e) => String(e && e.message), runId: RUN, recordOf: (id) => m._worker(id),
      });
      const rows = async () => ((await g.task.list({})).tasks);
      await retire(await rows()); // the pass that, on the base, stopped the worker before its turn ended
      assert.deepStrictEqual(stopCalls, [], 'no stop was requested while the hand-back awaits its evaluation');
      assert.ok(!m._worker('w1').stopRequested, 'the worker is still running');
      fs.writeFileSync(gate, 'go'); // the turn ends now
      await m.wait({ worker_ids: ['w1'], timeout_ms: 40000 });
      const ev = await until(() => m._worker('w1').lastEvaluation);
      await ev.promise;
      const landed = await core.task.get({ task_id: task.id });
      assert.deepStrictEqual([landed.state, landed.results.trigger], ['done', 'release'], 'the hand-back was evaluated');
      await retire(await rows()); // a later pass
      assert.deepStrictEqual(stopCalls, ['w1'], 'now it is retired');
      await m._waitExit('w1', 20000);
      assert.strictEqual(m._worker('w1').stopRequested, true);
    } finally { try { await m.shutdown(); } catch { /* best effort */ } }
  } finally {
    for (const [k, v] of [['FAKE_ANSWER_GATE_FILE', saved.gate], ['FAKE_FINISH_TURN_ON_END', saved.fin]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (worker) await worker.close();
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
});
