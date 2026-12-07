'use strict';
require('../helpers/tmp.cjs');
// policy-merge-batch.test.cjs: the integrates due in one pass are one merge call, checked once on the merged head, through the real core and the policy executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { env, PASS, RUN } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const spawnFor = (e) => (stepCore) => async (a) => { const id = a.worker_id || `bld-${a.task_id}`; await e.worker(id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: id }); return { id }; };
async function buildDone(e, taskId, files) {
  const t = await e.h.task.get({ task_id: taskId });
  for (const [f, body] of Object.entries(files)) write(t.worktree.path, f, body);
  commit(t.worktree.path, `task ${taskId}`);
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
// Works a, b, c, each in its own files, built and held; the run's merge check appends a line to a counter outside the repo and fails when bad.txt exists.
async function ready(e, extra = {}) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const ids = ['a', 'b', 'c'];
  for (const id of ids) await e.orch.task.create({ id, spec: `work ${id}`, acceptance: PASS, files_owned: [`src/${id}`], policy: PLAN });
  await e.exec({ spawnFor: spawnFor(e) }).tick();
  for (const id of ids) { await buildDone(e, id, { [`src/${id}/f.txt`]: `${id}\n`, ...(extra[id] || {}) }); await holds(e, id); }
  const counter = `${e.dir}/counter.txt`; const script = `${e.dir}/check.cjs`;
  fs.writeFileSync(script, "const fs = require('fs'); fs.appendFileSync(process.argv[2], 'x\\n'); process.exit(fs.existsSync('bad.txt') ? 1 : 0);\n");
  await e.orch.run.setMergeChecks({ merge_checks: [{ argv: [process.execPath, script, counter], timeout_ms: 20000 }] });
  return { repo, ids, counter };
}
const rowsOf = (e) => e.raw('SELECT DISTINCT id FROM integration').map((r) => r.id);
const steps = (out, step) => out.steps.filter((s) => s.step === step).map((s) => [s.task_id, s.outcome]);

test('three ready works are one merge call and one check run', async () => {
  const e = await env('batch-one-call');
  try {
    const { counter } = await ready(e);
    const out = await e.exec({ spawnFor: spawnFor(e) }).tick();
    assert.deepStrictEqual(steps(out, 'integrate'), [['a', 'done'], ['b', 'done'], ['c', 'done']]);
    assert.strictEqual(new Set(out.steps.map((s) => s.row_ref)).size, 1, 'every claim names the one row');
    const [id] = rowsOf(e); assert.strictEqual(rowsOf(e).length, 1);
    assert.deepStrictEqual((await e.h.integration.get({ id })).merged.filter((m) => m.by_this_call).map((m) => m.task_id), ['a', 'b', 'c']);
    assert.strictEqual(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 1, 'the merged head is checked once');
  } finally { await e.close(); }
});

test('a red batch goes to the last listed work, its text names every work, and the head never moves back', async () => {
  const e = await env('batch-red');
  try {
    const { repo } = await ready(e, { b: { 'bad.txt': 'x\n' } });
    const x = e.exec({ spawnFor: spawnFor(e) });
    await x.tick();
    const red = (await e.h.integration.list({})).integrations.filter((i) => i.passed === false);
    assert.strictEqual(red.length, 1, 'one red row for the batch');
    const head = () => execFileSync('git', ['-C', repo, 'rev-parse', `belay/integrate/${RUN}`]).toString().trim();
    assert.strictEqual(head(), red[0].head_sha);
    const next = await x.tick();
    assert.deepStrictEqual(steps(next, 'fix_checks'), [['c', 'done']]);
    const [fix] = e.raw('SELECT spec FROM task WHERE repairs = ?', 'c');
    assert.match(fix.spec, /landed 3 works/);
    for (const id of ['a', 'b', 'c']) assert.ok(fix.spec.includes(id), `names ${id}`);
    assert.strictEqual(head(), red[0].head_sha, 'the branch did not move');
  } finally { await e.close(); }
});

test('a work no longer ready at merge time is dropped and waits; the rest are one call', async () => {
  const e = await env('batch-dropped');
  try {
    await ready(e);
    // The orchestrator merges b by hand between its claim and the call: a done work cannot be cancelled, and a merged one is not due.
    const core = { ...e.h, policy: { ...e.h.policy, claim: async (a) => { const r = await e.h.policy.claim(a); if (a.step === 'integrate' && a.task_id === 'b') await e.orch.integration.merge({ task_ids: ['b'] }); return r; } } };
    const out = await e.exec({ spawnFor: spawnFor(e) }, core).tick();
    assert.deepStrictEqual(steps(out, 'integrate'), [['a', 'done'], ['b', 'skipped'], ['c', 'done']]);
    const byThisCall = (await e.h.integration.list({})).integrations.filter((i) => i.acted_by === 'policy').map((i) => i.merged.filter((m) => m.by_this_call).map((m) => m.task_id));
    assert.deepStrictEqual(byThisCall, [['a', 'c']], 'a and c are one policy call; b is in no row of it');
  } finally { await e.close(); }
});

test('a refusal of the call falls back to one merge per work: the others land and the bad one fails as a single step would', async () => {
  const e = await env('batch-refused');
  try {
    await ready(e);
    write((await e.h.task.get({ task_id: 'b' })).worktree.path, 'stray.txt', 'uncommitted\n');
    const out = await e.exec({ spawnFor: spawnFor(e) }).tick();
    assert.deepStrictEqual(steps(out, 'integrate'), [['a', 'done'], ['b', 'exception'], ['c', 'done']]);
    assert.match(e.raw("SELECT error FROM policy_step WHERE task_id = 'b' AND step = 'integrate'")[0].error, /E_PRECONDITION/);
    assert.strictEqual(rowsOf(e).length, 2, 'a and c each have their own row');
  } finally { await e.close(); }
});
