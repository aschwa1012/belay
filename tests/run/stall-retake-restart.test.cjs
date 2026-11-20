'use strict';
require('../helpers/tmp.cjs');
// A retake whose work is a worker restart writes no stamped row before the restart, so it counts as movement from the step's own `restart` claim (policy-exec.cjs restartOnce, the id from
// restart-key.cjs), newer than the retake's claim, under a first take's bounds. A retake refused again (the restart claim is an earlier life's, or none) only waits.
// The rows are the real core's: policy.claim reopens the skipped claim, policy.list answers them.
const test = require('node:test');
const assert = require('node:assert');
const Q = require('../../src/run/stall-quiet.cjs');
const RK = require('../../src/run/restart-key.cjs');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { openCore } = core('index.cjs');

const RUN = 'r1';
const WAIT = 'E_NOT_NOW: bld-1 is being restarted and is not up yet; the step is taken again once it is';
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, ...over });
const tasks = [T('N')];
const trig = { table: 'run', id: 'x' };
const cand = { worker: 'bld-1', step: 'build', trigger: { table: 'run', id: 'x', seq: 0 } };
const STEPS = ['build', 'relaunch'];

// A real retake of `build` with worker bld-1, then (when `restart`) the step's restart claim as restartOnce makes it. -> { rows, retake }
async function scene(restart, { restartFirst = false, step = 'build' } = {}) {
  cand.step = step;
  const d = sandbox();
  const orch = await openCore({ dataDir: `${d}/data`, caller: callerFor('orchestrator'), embed: false });
  try {
    await orch.run.attach({ adapter_pid: process.pid });
    const h = orch.harness();
    await orch.worker.write({ id: 'bld-1', substrate: 'claude-code', pid: process.pid, state: 'dead', session_id: 's-bld-1', last_event_at: Date.now(), worktree: d });
    const mk = () => h.policy.claim({ step: 'restart', trigger: { table: 'worker', id: RK.restartTriggerId(cand) }, worker_id: 'bld-1', claimant_pid: process.pid }).then((r) => h.policy.finish({ seq: r.row.seq, outcome: 'done', row_ref: 'worker:bld-1' }));
    const first = (await h.policy.claim({ step, trigger: trig, worker_id: 'bld-1', claimant_pid: process.pid })).row;
    await h.policy.finish({ seq: first.seq, outcome: 'skipped', error: WAIT });
    if (restart && restartFirst) await mk();
    await new Promise((r) => setTimeout(r, 5)); // the retake's claim is stamped later than the earlier life's restart
    const retake = (await h.policy.claim({ step, trigger: trig, worker_id: 'bld-1', claimant_pid: process.pid })).row;
    assert.strictEqual(retake.retake_of, WAIT);
    if (restart && !restartFirst) await mk();
    const rows = (await h.policy.list({})).rows;
    return { rows: rows.map((r) => ({ ...r, run_id: RUN })), retake: rows.find((r) => r.seq === retake.seq) };
  } finally { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(d); } }
}
const read = ({ rows, retake }) => Q.stallOf({ runId: RUN, tasks, integrations: [], steps: rows, failures: [] }, [], new Map(), { now: Number(retake.at) + 200000, pidAlive: (p) => p === process.pid });

test('a retake that has begun a restart is movement: no stall reading', async () => {
  const s = await scene(true);
  assert.strictEqual(s.retake.retake_of, WAIT); // no stamped write cleared it: the restart claim is the fact
  assert.strictEqual(read(s), null);
});

test('a retake refused again and only waiting is not movement', async () => {
  const q = read(await scene(false));
  assert.ok(q && q.open.includes('N') && q.waiting.some((w) => w.startsWith('build ')), JSON.stringify(q));
});

test('a restart claim from an earlier life of the step does not make this retake movement', async () => {
  const q = read(await scene(true, { restartFirst: true }));
  assert.ok(q && q.waiting.some((w) => w.startsWith('build ')), JSON.stringify(q));
});

test('a retake restarting past the age bound, or with a dead claimant, is not movement (a first take\'s bounds)', async () => {
  const s = await scene(true);
  const snap = { runId: RUN, tasks, integrations: [], steps: s.rows, failures: [] };
  assert.ok(Q.stallOf(snap, [], new Map(), { now: Number(s.retake.at) + 11 * 60000, pidAlive: (p) => p === process.pid }));
  assert.ok(Q.stallOf(snap, [], new Map(), { now: Number(s.retake.at) + 200000, pidAlive: () => false }));
});

test('a relaunch retake (the plan restart of a dead builder) reads the same way: movement once it has begun its restart, a wait before', async () => {
  const s = await scene(true, { step: 'relaunch' });
  assert.strictEqual(read(s), null);
  const w = read(await scene(false, { step: 'relaunch' }));
  assert.ok(w && w.waiting.some((x) => x.startsWith('relaunch ')), JSON.stringify(w));
});

test('the relaunch step takes the restart claim before it restarts the worker (the real code path)', async () => {
  const PR = require('../../src/run/policy-relaunch.cjs');
  const calls = [];
  const dead = { id: 'bld-1', state: 'dead', pid: 99999999, pid_created: 'x' };
  const env = {
    runId: RUN, dataDir: null,
    core: { task: { get: async () => ({ id: 'T', state: 'open', lease: null }) }, worker: { list: async () => ({ workers: [dead] }) }, run: { get: async () => ({ run: {} }) } },
    restartOnce: async () => { calls.push('claim'); return true; },
    restart: async () => { calls.push('restart'); return {}; },
    assign: async () => { calls.push('assign'); },
  };
  await PR.run({ step: 'relaunch', task_id: 'T', worker: 'bld-1', trigger: { table: 'task', id: 'T', seq: 1 } }, env).catch(() => {});
  assert.deepStrictEqual(calls.slice(0, 2), ['claim', 'restart']);
  assert.ok(STEPS.includes('relaunch'));
});
