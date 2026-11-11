'use strict';
require('../helpers/tmp.cjs');
// policy-parallel-cap.test.cjs — max_parallel_builds holds across the two passes that run while a merge does: a build the main pass has claimed
// (its tree and spawn still in flight, no lease yet) takes a slot, so the pass beside the merge does not build the next task past the cap.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { env, PASS } = require('./policy-review-env.cjs');
const { due } = require('../../src/run/policy-exec.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const spawnFor = (e, log, hold) => (stepCore) => async (a) => {
  log.push(`spawn-start:${a.task_id}`);
  if (hold && a.task_id === 'T1') await hold.p; // only the first build is held in its spawn
  const id = a.worker_id || `bld-${a.task_id}`; await e.worker(id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: id });
  log.push(`spawn-end:${a.task_id}`);
  return { id };
};
async function buildDone(e, taskId, file, body) {
  const t = await e.h.task.get({ task_id: taskId });
  write(t.worktree.path, file, body); commit(t.worktree.path, `task ${taskId}`);
  const w = await e.worker(t.lease.holder);
  await w.lease.release({ lease_id: t.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: taskId, trigger: 'release' })).state, 'done');
}
async function holds(e, taskId) {
  const review = await e.orch.task.create({ spec: `review ${taskId}`, depends_on: [taskId], acceptance: { verdict: true } });
  const w = await e.worker(`judge-${taskId}`);
  const a = await e.orch.task.assign({ task_id: review.id, worker_id: `judge-${taskId}` });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await e.h.task.evaluate({ task_id: review.id, worktree: e.dir, trigger: 'release' });
}
const defer = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const until = async (f, ms = 15000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('until timed out'); await new Promise((r) => setImmediate(r)); } };

test('due(): a build claimed and not yet leased takes a slot, a relaunch claim too, and a leased or done task is not counted twice', () => {
  const RUN = 'r';
  const plan = { build: { spawn: { agent_type: 'coder' } } };
  const open = (i, extra = {}) => ({ id: `T${i}`, seq: i, run_id: RUN, state: 'open', policy: plan, policy_rev: 1, depends_on: [], lease: null, acceptance: { commands: [] }, ...extra });
  const tasks = [1, 2].map((i) => open(i));
  const builds = (steps, ts = tasks) => due({ runId: RUN, tasks: ts, steps, maxBuilds: 1 }).filter((c) => c.step === 'build').map((c) => [c.task_id, !!c.capped]);
  assert.deepStrictEqual(builds([]), [['T1', false], ['T2', true]]);
  const started = { seq: 10, run_id: RUN, step: 'build', task_id: 'T1', outcome: 'started', trigger_table: 'task', trigger_id: 'T1', trigger_seq: 1 };
  assert.deepStrictEqual(builds([started]), [['T2', true]], 'T1 is being spawned: it holds the one slot');
  const leased = [open(1, { state: 'assigned', lease: { holder: 'w', expired: false } }), open(2)];
  assert.deepStrictEqual(builds([started], leased), [['T2', true]], 'once leased it counts once, as a lease');
  assert.deepStrictEqual(builds([{ ...started, outcome: 'done' }]), [['T2', false]], 'a finished claim holds no slot of its own (its lease does)');
});

test('two passes, cap 1: while the main pass spawns the first build, the pass beside its merge does not build the second', async () => {
  const e = await env('cap-two-passes');
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_parallel_builds: 1 });
    await e.orch.task.create({ id: 'm1', spec: 'm', acceptance: PASS, files_owned: ['src/m1'], policy: PLAN });
    await e.exec({ spawnFor: spawnFor(e, []) }).tick();
    await buildDone(e, 'm1', 'src/m1/f.txt', 'm1\n'); await holds(e, 'm1');
    await e.orch.task.create({ id: 'T1', spec: 'one', acceptance: PASS, files_owned: ['src/t1'], policy: PLAN });
    await e.orch.task.create({ id: 'T2', spec: 'two', acceptance: PASS, files_owned: ['src/t2'], policy: PLAN });
    const log = [], mergeGate = defer(), spawnGate = defer();
    const core = { ...e.h, policyAs: (seq) => { const v = e.h.policyAs(seq); return { ...v, integration: { ...v.integration, merge: async (a) => { log.push('merge-start'); await mergeGate.p; return v.integration.merge(a); } } }; } };
    const x = e.exec({ spawnFor: spawnFor(e, log, spawnGate) }, core);
    const main = x.tick();
    await until(() => log.includes('merge-start') && log.includes('spawn-start:T1'));
    const side = x.tick(); // a merge is running: this starts the pass beside it, while T1's spawn is still in flight and holds no lease
    await x.settle(); // the pass beside the merge has ended: it had its chance to take T2
    assert.deepStrictEqual(log.filter((l) => l.startsWith('spawn-start')), ['spawn-start:T1'], 'T2 is not spawned under cap 1');
    spawnGate.open(); mergeGate.open();
    await main; await side; await x.settle();
    assert.deepStrictEqual(log.filter((l) => l.startsWith('spawn-start')), ['spawn-start:T1'], 'and not afterwards either: T1 holds the slot');
  } finally { await e.close(); }
});
