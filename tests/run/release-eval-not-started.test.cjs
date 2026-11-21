'use strict';
// A hand-back whose release evaluation never starts (a failed turn-end read, or an operation that took the worker's slot and then
// failed while the worker stays live) writes no result. Once the watch entry has aged out and the owner runs no check at all, the
// orchestrator is woken once with the call that runs it. The entry stays watched: it holds the close and a result that lands after
// all still wakes. A queued or chained evaluation, and an activity reading that is stale or missing, wake nothing. Fake cores, a set clock.
require('../helpers/tmp.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RE = require('../../src/run/release-eval.cjs');

const RUN = 'r1';
const mk = () => ({ id: 't1', run_id: RUN, state: 'released', seq: 5, spec: 's', handoff: { by: 'w1', at: 1000, lease_id: 'l1', result: { summary: 'done' } }, results: null });
const liveRow = { id: 'w1', run_id: RUN, pid_alive: true, state: 'running', mid_turn: 0, turns: 3 };
const idle = () => ({ items: [], stale: false });
const AGED = RE.PENDING_MAX_MS + 1;

async function watched(opts, task = mk()) {
  const core = { task: { list: async () => ({ tasks: [task] }), get: async () => task }, memory: { events: async () => ({ events: [] }), recordEvent: async () => ({}) } };
  const seen = new Map();
  let clock = 0;
  const o = { holdMs: 0, now: () => clock, workers: [liveRow], ...opts };
  const first = await RE.enrichWakes(core, RUN, [{ event: 'turn_end', worker_id: 'w1', turn: 3, seq: 10, text: 'belay: worker w1 ended a turn.' }], seen, o);
  assert.deepStrictEqual(first[0].evaluating, ['t1']);
  return { task, seen, poll: (at) => { clock = at; return RE.enrichWakes(core, RUN, [], seen, o); } };
}

test('an aged hand-back with an idle owner is a wake naming task_evaluate, once; it stays watched, holds the close, and a late result still wakes', async () => {
  const { task, seen, poll } = await watched({ activity: idle });
  assert.deepStrictEqual(await poll(RE.PENDING_MAX_MS), [], 'not before the entry has aged out');
  const out = await poll(AGED);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].event, 'evaluated');
  assert.strictEqual(out[0].task_id, 't1');
  assert.match(out[0].text, /task t1 could not be evaluated at release \(E_NOT_STARTED\); call task_evaluate to run it/);
  assert.deepStrictEqual([...seen.pending.keys()], ['t1'], 'still watched');
  assert.deepStrictEqual(RE.evaluatingHolds(seen, [liveRow], RUN), ['eval:t1'], 'still holds the close');
  assert.deepStrictEqual(await poll(AGED + 60000), [], 'said once');
  // the evaluation was queued after all, gets its slot and lands
  task.state = 'done';
  task.results = { trigger: 'release', evaluated_at: 5000, passed: true, executable: true, checks: [{ kind: 'command', passed: true, executable: true }], queued: { ahead: 2, waited_ms: 950000 } };
  const later = await poll(AGED + 200000);
  assert.strictEqual(later.length, 1);
  assert.match(later[0].text, /task t1 evaluated at release: passed, done/);
  assert.deepStrictEqual([...seen.pending.keys()], []);
  assert.deepStrictEqual(RE.evaluatingHolds(seen, [liveRow], RUN), []);
});

test('a told entry leaves the watch when a called evaluation wrote a result', async () => {
  const { task, seen, poll } = await watched({ activity: idle });
  assert.strictEqual((await poll(AGED)).length, 1);
  task.results = { evaluated_at: 5000, passed: false, executable: true, checks: [] }; // the orchestrator's task_evaluate: its answer is the call's own
  assert.deepStrictEqual(await poll(AGED + 1000), []);
  assert.deepStrictEqual([...seen.pending.keys()], []);
});

test('no wake while the owner runs any check: its own, or another task\'s (a queue for a slot, the worker\'s own chain)', async () => {
  for (const ids of [['t1'], ['other'], ['t0']]) {
    const w = await watched({ activity: () => ({ stale: false, items: [{ kind: 'evaluation_check', task_ids: ids, ms: 300000 }] }) });
    assert.deepStrictEqual(await w.poll(AGED), [], `check of ${ids[0]} running`);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  }
});

test('no wake when the owner\'s activity is unknown: no data dir, a failed read, a stale reading, a stale stamp on disk', async () => {
  const cases = { none: {}, threw: { activity: () => { throw new Error('read failed'); } }, stale: { activity: () => ({ items: [], stale: true }) } };
  for (const [name, opts] of Object.entries(cases)) {
    const w = await watched(opts);
    assert.deepStrictEqual(await w.poll(AGED), [], name);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-started-'));
  try {
    // a check that IS running, in a file a live owner stamped 11 s ago (the set clock is what activity.read compares updated_at with)
    fs.writeFileSync(path.join(dir, 'activity.json'), JSON.stringify({ owner_pid: process.pid, updated_at: AGED - 11000, items: [{ id: 'x', kind: 'evaluation_check', task_ids: ['t1'], argv: ['node', 'slow.js'], since: AGED - 400000 }] }));
    const w = await watched({ dataDir: dir });
    assert.deepStrictEqual(await w.poll(AGED), []);
    assert.deepStrictEqual([...w.seen.pending.keys()], ['t1']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an announced release evaluation kept from starting is recorded at once: a failure for an operation, a cancel for a park or a close', async () => {
  const start = async (hold) => {
    const events = [], task = mk();
    const core = { task: { list: async () => ({ tasks: [task] }), evaluate: async () => { throw new Error('must not run'); }, get: async () => task }, memory: { recordEvent: async (e) => { events.push(e); return {}; } } };
    const ctx = { core, runId: RUN, shutdownFlags: {} };
    const w = { id: 'w1', turns: 3, op: null, substrate: 'claude-code' };
    assert.deepStrictEqual((await RE.notePending(w, ctx)).ids, ['t1']); // the turn's answer says evaluating t1
    hold(w, ctx); // taken between the turn's row and the start
    assert.strictEqual(RE.startRelease(w, ctx), null);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].kind, 'release_failed');
    assert.strictEqual(events[0].task_id, 't1');
    assert.strictEqual(JSON.parse(events[0].message).turn, 3);
    return events[0].code;
  };
  assert.strictEqual(await start((w) => { w.op = { name: 'resume' }; }), 'E_NOT_STARTED');
  assert.strictEqual(await start((w) => { w.stopRequested = true; }), 'E_NOT_STARTED');
  assert.strictEqual(await start((w) => { w.parkRequested = true; }), 'E_CANCELLED');
  assert.strictEqual(await start((w, ctx) => { ctx.shutdownFlags.closing = true; }), 'E_CANCELLED');
});
