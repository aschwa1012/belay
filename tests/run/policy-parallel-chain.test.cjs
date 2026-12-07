'use strict';
require('../helpers/tmp.cjs');
// policy-parallel-chain.test.cjs — the integrate chain of a pass. A claim the store refuses is that step's exception and never an unhandled
// rejection, and the merges after it in the chain still run; and a side pass and the looping main pass never both start a merge chain.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { AsyncLocalStorage } = require('node:async_hooks');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { env, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const spawnFor = (e) => (stepCore) => async (a) => { const id = a.worker_id || `bld-${a.task_id}`; await e.worker(id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: id }); return { id }; };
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

test('a claim that rejects for a chained integrate while the pass awaits a build: no unhandled rejection, tick resolves, the merge after it still runs', async () => {
  const e = await env('chain-reject');
  const seen = [];
  const onU = (r) => { seen.push(String(r && r.message)); };
  process.on('unhandledRejection', onU);
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    for (const id of ['m1', 'm2']) await e.orch.task.create({ id, spec: id, acceptance: PASS, files_owned: [`src/${id}`], policy: PLAN });
    await e.exec({ spawnFor: spawnFor(e) }).tick();
    for (const id of ['m1', 'm2']) { await buildDone(e, id, `src/${id}/f.txt`, `${id}\n`); await holds(e, id); }
    await e.orch.task.create({ id: 'b2', spec: 'b', acceptance: PASS, files_owned: ['src/b2'], policy: PLAN });
    const core = { ...e.h, policy: { ...e.h.policy, claim: async (a) => { if (a.step === 'integrate' && a.task_id === 'm1') { await new Promise((r) => setTimeout(r, 5)); throw Object.assign(new Error('owner unreachable (test)'), { code: 'E_UNAVAILABLE' }); } return e.h.policy.claim(a); } } };
    const slow = (stepCore) => async (a) => { await new Promise((r) => setTimeout(r, 300)); return spawnFor(e)(stepCore)(a); };
    const out = await e.exec({ spawnFor: slow }, core).tick();
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(seen, [], 'no unhandled rejection');
    assert.deepStrictEqual(out.steps.map((s) => [s.task_id, s.step, s.outcome]).sort(), [['b2', 'build', 'done'], ['m2', 'integrate', 'done']], 'the build and the second merge ran; the refused claim wrote nothing');
  } finally { process.off('unhandledRejection', onU); await e.close(); }
});

test('a side pass and the looping main pass never both start a merge chain: no two merge calls overlap, and m3 and m4 are one call', async () => {
  const e = await env('chain-two-passes');
  const als = new AsyncLocalStorage();
  const log = [];
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    for (const id of ['m1', 'm3', 'm4']) await e.orch.task.create({ id, spec: id, acceptance: PASS, files_owned: [`src/${id}`], policy: PLAN });
    await e.exec({ spawnFor: spawnFor(e) }).tick();
    for (const id of ['m1', 'm3', 'm4']) await buildDone(e, id, `src/${id}/f.txt`, `${id}\n`);
    await holds(e, 'm1');
    const g1 = defer(), g3 = defer(), gS = defer(), relS = defer(), relP = defer();
    let afterM1 = false, pRunGets = 0, stallS = false;
    let inFlight = 0, overlap = false; const calls = [];
    const merge = (v) => async (a) => {
      const id = a.task_ids[0]; log.push(`merge-start:${id}`); calls.push(a.task_ids.join('+'));
      if (++inFlight > 1) overlap = true;
      try {
        if (id === 'm1') await g1.p; if (id === 'm3') await g3.p;
        const r = await v.integration.merge(a); log.push(`merge-end:${id}:${r.state}`); if (id === 'm1') afterM1 = true; return r;
      } finally { inFlight--; }
    };
    const runGet = async (a) => {
      const who = als.getStore();
      if (who === 'P' && afterM1 && ++pRunGets === 2) { log.push('P-stall'); await relP.p; }
      if (who === 'S' && stallS) { stallS = false; log.push('S-stall'); relP.open(); await relS.p; }
      return e.h.run.get(a);
    };
    const core = { ...e.h, run: { ...e.h.run, get: runGet }, policyAs: (seq) => { const v = e.h.policyAs(seq); return { ...v, integration: { ...v.integration, merge: merge(v) } }; } };
    const sSpawn = (stepCore) => async (a) => { log.push(`spawn:${a.task_id}`); await gS.p; return spawnFor(e)(stepCore)(a); };
    const x = e.exec({ spawnFor: sSpawn }, core);
    const P = als.run('P', () => x.tick());
    await until(() => log.includes('merge-start:m1'));
    await e.orch.task.create({ id: 'b2', spec: 'b2', acceptance: PASS, files_owned: ['src/b2'], policy: PLAN });
    await holds(e, 'm3'); await holds(e, 'm4');
    als.run('S', () => x.tick());
    await until(() => log.includes('spawn:b2'));
    g1.open();
    await until(() => log.includes('P-stall'));
    stallS = true; gS.open(); // the side pass finishes its build and reaches m3 while no merge is flagged
    await until(() => log.includes('merge-start:m3'));
    relS.open();
    const t0 = Date.now();
    await until(() => calls.length > 2 || Date.now() - t0 > 4000, 6000); // a second pass that wrongly started a merge would show as a third call
    g3.open();
    await P; await x.settle();
    assert.ok(!overlap, `two merge calls overlapped: ${JSON.stringify(log)}`);
    assert.deepStrictEqual(calls, ['m1', 'm3+m4'], 'the works that became ready during the first merge are one call, the next');
  } finally { await e.close(); }
});
