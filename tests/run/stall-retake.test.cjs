'use strict';
require('../helpers/tmp.cjs');
// A retaken step (claim reopened from a skipped E_NOT_NOW, its `retake_of` set) is a wait while it only re-checks, and at work once it passes
// its gate: core clears `retake_of` on its first stamped write (policy-stamp.cjs overrides), and the row reads as a first take, under the same bounds (live claimant, age).

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const Q = require('../../src/run/stall-quiet.cjs');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const RK = require('../../src/run/restart-key.cjs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { wakeId } = require('../../src/run/wake-pipe.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { untaken } = require('../../src/run/stall-wake.cjs');
const { openCore } = core('index.cjs');

const RUN = 'r1';
const LIVE = 4242;
const WAIT = 'E_NOT_NOW: the tree of X is not clear (a branch on it can still merge); the claim is reopened and the step retaken once it is';
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, ...over });
const tasks = [T('N'), T('X', { state: 'done', handoff: { by: 'b', at: 1 }, results: { trigger: 'release', evaluated_at: 2, executable: true, passed: true, checks: [] } })];
const row = (over) => ({ seq: 7, run_id: RUN, step: 'follow_up', task_id: 'X', trigger_table: 'task', trigger_id: 'X', trigger_seq: 100, policy_rev: 1, outcome: 'started', error: null, finished_at: null, claimant_pid: LIVE, ...over });
const snapOf = (r) => ({ runId: RUN, tasks, integrations: [], steps: [r], failures: [] });

// One retake claimed at `at`, polled every 2 s for `mins` minutes, the retake_of as given.
function drive(retakeOf, mins, step = 'follow_up') {
  const c = { t: 1000000 }, t0 = c.t, at = c.t, out = [];
  const w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false });
  for (; c.t - t0 <= mins * 60000; c.t += 2000) for (const e of w.poll(new Map(), snapOf(row({ step, retake_of: retakeOf, at })), [])) out.push({ min: (c.t - t0) / 60000, text: e.text });
  return out;
}

test('a retake at work (passed its gate) past the stall threshold raises no stall wake while its claimant lives and the bound holds', () => {
  assert.deepStrictEqual(drive(null, 8), []);
});

test('a retake at work is bounded like a first take: past the step bound it is named, not moving', () => {
  const out = drive(null, 12);
  assert.ok(out.length >= 1 && out[0].min > 9, JSON.stringify(out));
});

test('a retake that only waits is still not movement: it wakes within 5 minutes', () => {
  const out = drive(WAIT, 8);
  assert.ok(out.length >= 1 && out[0].min <= 5, JSON.stringify(out));
});

test('a retake at work with a dead claimant is not movement', () => {
  const snap = snapOf(row({ retake_of: null, at: 1000000, claimant_pid: 999999 }));
  const q = Q.stallOf(snap, [], new Map(), { now: 1000000 + 300000, pidAlive: (p) => p === LIVE });
  assert.ok(q && q.open.includes('N'), JSON.stringify(q));
});

test('quietOf, fingerprint and the waiting list agree: a waiting retake is listed waiting, a retake at work is not', () => {
  const ctx = { now: 1000000 + 300000, pidAlive: (p) => p === LIVE };
  const waiting = Q.stallOf(snapOf(row({ retake_of: WAIT, at: 1000000 })), [], new Map(), ctx);
  assert.ok(waiting && waiting.waiting.some((s) => s.startsWith('follow_up X')), JSON.stringify(waiting));
  assert.strictEqual(Q.stallOf(snapOf(row({ retake_of: null, at: 1000000 })), [], new Map(), ctx), null); // at work: the run moves
  assert.strictEqual(Q.fingerprint(snapOf(row({ retake_of: WAIT }))), Q.fingerprint(snapOf(row({ retake_of: null })))); // a started step is counted by its seq alone
});

test('core: a retaken claim keeps retake_of until its first stamped write, which clears it; a step that writes nothing is still a wait', async () => {
  const d = sandbox();
  const orch = await openCore({ dataDir: `${d}/data`, caller: callerFor('orchestrator'), embed: false });
  try {
    await orch.run.attach({ adapter_pid: process.pid });
    const h = orch.harness();
    const trig = { table: 'run', id: 'x' };
    const first = (await h.policy.claim({ step: 'build', trigger: trig, claimant_pid: process.pid })).row;
    await h.policy.finish({ seq: first.seq, outcome: 'skipped', error: WAIT });
    const re = (await h.policy.claim({ step: 'build', trigger: trig, claimant_pid: process.pid })).row;
    assert.strictEqual(re.retake_of, WAIT);
    const get = async () => (await h.policy.list({})).rows.find((r) => r.seq === re.seq);
    assert.strictEqual((await get()).retake_of, WAIT, 'nothing written yet: still a wait');
    await h.policyAs(re.seq).task.create({ spec: 'work the retake does' });
    const at = await get();
    assert.strictEqual(at.retake_of, null);
    assert.strictEqual(at.outcome, 'started');
  } finally { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(d); } }
});

// ---- stall-retake-clock: A step retaken forever on an E_NOT_NOW that is not a busy, tree-held or unheld wait ("the tree of X ... ----
{
const RUN = 'r1';
const LIVE = 4242;
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, ...over });
const tasks = [T('N'), T('X', { state: 'done', handoff: { by: 'b', at: 1 }, results: { trigger: 'release', evaluated_at: 2, executable: true, passed: true, checks: [] } })];
function drive(waitText, mins = 30) {
  const c = { t: 1000000 }, t0 = c.t, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false }), out = [];
  for (let i = 0; c.t - t0 <= mins * 60000; i++, c.t += 2000) {
    const row = { seq: 7, run_id: RUN, step: 'follow_up', task_id: 'X', trigger_table: 'task', trigger_id: 'X', trigger_seq: 100, policy_rev: 1,
      ...(i % 20 === 0 ? { outcome: 'started', error: null, retake_of: waitText, at: c.t, claimant_pid: LIVE, finished_at: null } : { outcome: 'skipped', error: waitText, retake_of: waitText, at: c.t - 50, claimant_pid: LIVE, finished_at: c.t - 40 }) };
    for (const e of w.poll(new Map(), { runId: RUN, tasks, integrations: [], steps: [row], failures: [] }, [])) out.push({ min: (c.t - t0) / 60000, text: e.text });
  }
  return out;
}

test('control: the same alternation on a busy-worker wait wakes (a retake of a wait is told from a first take)', () => {
  const out = drive('E_NOT_NOW: waiting for builder b1, busy with task Q, waiting since 5; the claim is reopened and the step retaken once it is free');
  assert.ok(out.length >= 1 && out[0].min <= 5, JSON.stringify(out));
});

test('a retake of "the tree of X is not clear" seen on 1 poll in 20 must not keep the run "moving": a wake within 5 minutes', () => {
  const out = drive('E_NOT_NOW: the tree of X is not clear (a branch on it can still merge); the claim is reopened and the step retaken once it is');
  assert.ok(out.length >= 1 && out[0].min <= 5, `expected a wake within 5 min, got ${JSON.stringify(out)}`);
});
}

// ---- stall-retake-restart: A retake whose work is a worker restart writes no stamped row before the restart, so it counts as ... ----
{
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
}

// ---- stall-wake-restart-id: the time wake's delivery id is made of the stalled rows, not of a counter of the watcher's process. ... ----
{
const assert = require('node:assert/strict');

const RUN = 'r1';
const plan = { build: null, review: { worker: 'rv' } };
const snap = (seq, steps = []) => ({ runId: RUN, tasks: [{ id: 'T', seq, run_id: RUN, state: 'open', policy: plan, policy_rev: 1, depends_on: [], lease: null }], integrations: [], steps, failures: [] });
const workers = [{ id: 'rv', run_id: RUN, state: 'running', pid_alive: true, mid_turn: 0, turns: 1 }];
const mod = () => import(pathToFileURL(path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs')).href);

test('a second delivered stall is not submitted again by a rebuilt watcher over unchanged rows', async () => {
  const { decide } = await mod();
  let t = 1000000;
  const make = () => createStallWatcher({ core: {}, runId: RUN, now: () => t });
  const seen = new Map(), w = make(), delivered = new Set();
  w.poll(seen, snap(1), workers); t += 120000;
  delivered.add(wakeId(RUN, w.poll(seen, snap(1), workers)[0]));
  w.poll(seen, snap(2), workers); t += 120000;
  delivered.add(wakeId(RUN, w.poll(seen, snap(2), workers)[0]));
  assert.strictEqual(delivered.size, 2, 'two stalls, two ids');
  const restart = make(); restart.poll(new Map(), snap(2), workers); t += 120000;
  const again = restart.poll(new Map(), snap(2), workers)[0];
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, again), text: again.text }, delivered), 'skip');
});

test('a stall after a task row moved is not lost to a delivered id, though a policy step has a larger seq', async () => {
  const { decide } = await mod();
  let t = 1000000;
  const make = () => createStallWatcher({ core: {}, runId: RUN, now: () => t });
  const step = [{ seq: 100, run_id: RUN, step: 'note_flaky', task_id: 'previous', outcome: 'done', row_ref: 'task:previous' }];
  const w = make(); w.poll(new Map(), snap(1, step), workers); t += 120000;
  const delivered = new Set([wakeId(RUN, w.poll(new Map(), snap(1, step), workers)[0])]);
  const restart = make(); restart.poll(new Map(), snap(2, step), workers); t += 120000;
  const next = restart.poll(new Map(), snap(2, step), workers)[0];
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, next), text: next.text }, delivered), 'submit');
});

test('the same stalled rows give the same id from any watcher, and the id carries no counter', () => {
  let t = 1000000;
  const ids = [0, 1].map(() => { const w = createStallWatcher({ core: {}, runId: RUN, now: () => t }); w.poll(new Map(), snap(5), workers); t += 120000; return wakeId(RUN, w.poll(new Map(), snap(5), workers)[0]); });
  assert.strictEqual(ids[0], ids[1]);
});
}

// ---- stall-wake-redmerge: a dependency merged with failed checks is not landed: the executor's build gate waits for its ... ----
{
const T = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 1, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });

function rows(passed) {
  const X = T('X', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed } });
  const RX = T('RX', { seq: 6, state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  const C = T('C', { seq: 50, policy: PLAN, policy_rev: 1, depends_on: ['X'] });
  const i1 = { id: 'i1', run_id: 'r1', seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', passed, task_ids: ['X'], checks: [] };
  const steps = [{ seq: 60, run_id: 'r1', step: 'integrate', task_id: 'X', outcome: 'started', trigger_table: 'task', trigger_id: 'X', trigger_seq: 5, at: 40 }];
  return { runId: 'r1', tasks: [X, RX, C], integrations: [i1], steps, roundSteps: steps, failures: [], rounds: { caps: { max: 2, hard: null } } };
}

test('a dependency merged with failed checks and being re-merged is not landed: its dependent is not named stalled', () => {
  const snap = rows(false);
  assert.deepStrictEqual(due(snap).filter((c) => c.task_id === 'C'), [], 'the build gate waits for the re-merge');
  assert.deepStrictEqual(untaken(snap), [], 'the plan is carrying C behind X, so the wake names nothing');
});

test('a dependency merged green is landed: a dependent nothing carries is named', () => {
  const snap = rows(true);
  snap.steps = []; snap.roundSteps = [];
  assert.deepStrictEqual(due(snap).filter((c) => c.task_id === 'C').map((c) => c.step), ['build']);
  assert.deepStrictEqual(untaken(snap), [], 'C is due, so the plan carries it the ordinary way');
});
}
