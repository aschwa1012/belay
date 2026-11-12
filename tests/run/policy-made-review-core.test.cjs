'use strict';
require('../helpers/tmp.cjs');
// policy-made-review-core.test.cjs — a review the orchestrator made with a review step of its own, against the REAL core and executor: one review over A and B,
// assigned (or its reviewer spawned) when both are done and not before, a verdict per task (A holds, B is refuted and gets one fix), the figures task_create
// answers, and the two creations the core refuses or notes. No model, no sleep: every wait is on the event it needs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, workDone, stepRows, reviewsOf, tasksNow, PASS, REST } = require('./policy-review-env.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const TA = require('../../src/core/task-agents.cjs');

const test = guarded(nodeTest);
const SPAWN = { agent_type: 'reviewer' };
const HOLDS = { verdict: 'holds', summary: 'fine', findings: [] };
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const PLAN = { review: { worker: 'rv' }, ...REST };
const NO_REVIEW = { review: null, ...REST }; // the plan makes no review of the works: the orchestrator's review over both is the only one

// The hand-back of a review: a verdict for each task, evaluated as the run manager does.
async function handBack(e, reviewId, rv, result) {
  const w = await e.worker(rv);
  const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', reviewId)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: reviewId, worktree: e.dir, trigger: 'release' });
}

test('one review over A and B with review: { worker }: assigned when both are done, not before; A holds, B is refuted and gets one fix; the plan made no review of its own', async () => {
  const e = await env('made-named');
  try {
    const a = await workDone(e, NO_REVIEW, { builder: 'builder-1', label: 'a' });
    const b0 = await e.orch.task.create({ spec: 'b: write b.txt', acceptance: PASS, policy: NO_REVIEW });
    const R = await e.orch.task.create({ spec: 'review a and b', depends_on: [a.work.id, b0.id], acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
    await e.worker('rv');
    const x = e.exec();
    assert.deepStrictEqual((await x.tick()).steps, [], 'B is not done: nothing is assigned');
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', R.id)[0].n, 0);
    const b = await workDone(e, NO_REVIEW, { builder: 'builder-2', existing: b0 });
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['review', R.id, 'done']], JSON.stringify(stepRows(e).map((s) => s.error)));
    assert.strictEqual(e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC', R.id)[0].holder, 'rv');
    const claim = stepRows(e)[0];
    assert.deepStrictEqual([claim.trigger_table, claim.trigger_id, claim.row_ref.startsWith('lease:') || claim.row_ref], ['task', R.id, claim.row_ref]);
    assert.strictEqual(reviewsOf(e, a.work.id).length, 1, 'the one review the orchestrator made: the plan made none');
    assert.deepStrictEqual((await x.tick()).steps, [], 'level-triggered');
    // The reviewer judges each task: A holds, B is refuted.
    const done = await handBack(e, R.id, 'rv', { summary: 'mixed', verdicts: { [a.work.id]: HOLDS, [b.work.id]: REFUTED } });
    assert.strictEqual(done.state, 'released');
    const tasks = await tasksNow(e);
    assert.deepStrictEqual(tasks.filter((t) => [a.work.id, b.work.id].includes(t.id)).map((t) => t.review.state), ['holds', 'refuted']);
    const next = await x.tick();
    assert.deepStrictEqual(next.steps.map((s) => [s.step, s.task_id, s.outcome]).sort(), [['fix', b.work.id, 'done'], ['integrate', a.work.id, 'done']].sort(), JSON.stringify(stepRows(e).map((s) => s.error))); // A merges on its own claim, B gets its fix
    assert.strictEqual((await tasksNow(e)).find((t) => t.id === a.work.id).integration.state, 'merged');
    // A is merged now: a dependent the plan builds after A's merge can be built, so a review over A and it is no deadlock (the refusal reads the merge, not only the plans).
    const c = await e.orch.task.create({ id: 'c-after-a', spec: 'c', acceptance: PASS, depends_on: [a.work.id], policy: { build: { worker: 'w1' }, ...NO_REVIEW } });
    assert.ok((await e.orch.task.create({ id: 'rv-ac', spec: 'review a and c', depends_on: [a.work.id, c.id], acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } })).id, 'accepted: A is already merged');
    const fixes = (await tasksNow(e)).filter((t) => t.repairs);
    assert.deepStrictEqual(fixes.map((f) => [f.repairs, f.lease && f.lease.holder]), [[b.work.id, 'builder-2']], 'one fix, to the builder of B');
    assert.deepStrictEqual(stepRows(e).map((s) => s.outcome), ['done', 'done', 'done'], 'no exception');
  } finally { await e.close(); }
});

test('the same with spawn and a share label: one reviewer is spawned for the label, in the first covered task\'s tree', async () => {
  const e = await env('made-spawn');
  try {
    const a = await workDone(e, NO_REVIEW, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, NO_REVIEW, { builder: 'builder-2', label: 'b' });
    const R1 = await e.orch.task.create({ spec: 'review a', depends_on: [a.work.id], acceptance: { verdict: true }, policy: { review: { spawn: SPAWN, share: 'api' } } });
    const R2 = await e.orch.task.create({ spec: 'review b', depends_on: [b.work.id], acceptance: { verdict: true }, policy: { review: { spawn: SPAWN, share: 'api' } } });
    const spawned = [];
    const spawnFor = () => async (args) => { spawned.push(args); await e.worker(args.worker_id, args.worktree); await e.orch.task.assign({ task_id: args.task_id, worker_id: args.worker_id }); return { id: args.worker_id }; };
    const x = e.exec({ spawnFor });
    const out = await x.tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.task_id, s.outcome]), [['review', R1.id, 'done']], JSON.stringify(stepRows(e).map((s) => s.error)));
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].worktree, a.tree);
    assert.strictEqual(stepRows(e)[0].share, 'api');
    const rev = spawned[0].worker_id;
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', R1.id)[0];
    await (await e.worker(rev)).lease.release({ lease_id: lease.id, reason: 'done', result: HOLDS });
    await e.h.task.evaluate({ task_id: R1.id, worktree: e.dir, trigger: 'release' });
    const second = await x.tick();
    assert.deepStrictEqual(second.steps.map((s) => [s.step, s.task_id]).filter((s) => s[0] === 'review'), [['review', R2.id]], 'the label\'s reviewer takes the second review');
    assert.strictEqual(spawned.length, 1, 'one reviewer for the label');
    assert.strictEqual(e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC', R2.id)[0].holder, rev);
  } finally { await e.close(); }
});

test('the figures: a made review with a spawn counts one reviewer, and the works it covers no longer count the reviewers their plans would have spawned', async () => {
  const e = await env('made-figures');
  try {
    const plan = { review: { spawn: SPAWN }, ...REST };
    const pre = await e.orch.task.create({ tasks: [{ id: 'a', spec: 'a', acceptance: PASS, policy: plan }, { id: 'b', spec: 'b', acceptance: PASS, policy: plan }], preview: true });
    assert.strictEqual(pre.agents.reviewers, 2, 'before the review: each work\'s plan spawns a reviewer');
    await e.orch.task.create({ tasks: [{ id: 'a', spec: 'a', acceptance: PASS, policy: plan }, { id: 'b', spec: 'b', acceptance: PASS, policy: plan }] });
    const before = TA.of(e.orch.owner.engine.store, [], 'test-run');
    assert.strictEqual(before.pending_spawns.reviewers, 2, 'the two plans have two reviewers to spawn');
    const rv = { id: 'rv-ab', spec: 'review a and b', depends_on: ['a', 'b'], acceptance: { verdict: true }, policy: { review: { spawn: SPAWN } } };
    const R = await e.orch.task.create({ tasks: [rv], preview: true });
    assert.strictEqual(R.agents.reviewers, 1, 'the one review spawns one reviewer');
    assert.strictEqual(R.agents.pending_spawns, undefined, 'and the plans of a and b spawn none of their own: a work with a review has no plan review');
    const real = await e.orch.task.create({ tasks: [rv] });
    assert.deepStrictEqual(real.agents, R.agents, 'a preview and the create agree');
    assert.strictEqual(R.tasks[0].plan, 'r:spawn(reviewer)');
  } finally { await e.close(); }
});

test('a review that could never start is refused at creation, with the reason and the ways out; the cases that can start are allowed', async () => {
  const e = await env('made-deadlock');
  try {
    const built = (id, deps, extra = {}) => ({ id, spec: id, acceptance: PASS, depends_on: deps, policy: { build: { worker: 'w1' }, ...REST, ...extra } });
    await e.orch.task.create({ tasks: [built('a', []), built('b', ['a']), built('c', ['b']), { id: 'h', spec: 'hand', acceptance: PASS, depends_on: ['a'], policy: { build: null, ...REST } }, built('n', [], { integrate: null }), built('m', ['n'])] });
    const review = (deps, extra = {}) => ({ id: `rv-${deps.join('')}`, spec: 'review', depends_on: deps, acceptance: { verdict: true }, policy: { review: { worker: 'rv' } }, ...extra });
    for (const deps of [['a', 'b'], ['a', 'c'], ['c', 'a']]) {
      await assert.rejects(() => e.orch.task.create(review(deps)), (err) => err.code === 'E_ARGS' && err.detail.reason === 'review_waits_for_merge' && /could never start/.test(err.message) && /Make one review of each/.test(err.message) && /build \S+ yourself with task_assign/.test(err.message) && !/tree_of/.test(err.message), deps.join());
      const pre = await e.orch.task.create({ ...review(deps), preview: true });
      assert.strictEqual(pre.refused && pre.refused.code, 'E_ARGS', 'the preview raises the same refusal as data');
    }
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE id LIKE 'rv-%'")[0].n, 0, 'nothing was written');
    // Allowed: a pair where the dependent is hand-built (needs only the predecessor done), a predecessor whose plan does not merge, unrelated tasks, and a review of one task.
    for (const deps of [['a', 'h'], ['n', 'm'], ['b', 'h'], ['a']]) await e.orch.task.create(review(deps, { id: `ok-${deps.join('')}` }));
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE id LIKE 'ok-%'")[0].n, 4);
  } finally { await e.close(); }
});

test('the dependent built with tree_of its predecessor is assignable once the predecessor is done, merged or not: a review over both can start', async () => {
  const e = await env('made-tree-of');
  try {
    const repo = require('../core/worktree-helpers.cjs').makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const a = await workDone(e, { fix: 'builder', re_review: 'refuter', integrate: 'on_hold', review: null }, { builder: 'builder-1', label: 'a', repo });
    const b = await e.orch.task.create({ spec: 'b: after a', acceptance: PASS, depends_on: [a.work.id], tree_of: a.work.id, policy: { build: null, ...NO_REVIEW } });
    const R = await e.orch.task.create({ spec: 'review a and b', depends_on: [a.work.id, b.id], acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
    assert.ok(R.id, 'accepted');
    assert.notStrictEqual((await tasksNow(e)).find((t) => t.id === a.work.id).integration && (await tasksNow(e)).find((t) => t.id === a.work.id).integration.state, 'merged', 'a is done and not merged');
    await e.worker('builder-1', a.tree);
    const assigned = await e.orch.task.assign({ task_id: b.id, worker_id: 'builder-1' });
    assert.ok(assigned.new_lease, 'b is assignable with a done and unmerged: the review over both can reach its turn');
  } finally { await e.close(); }
});

test('the read bounds hold: a 200-task pass reads the task list, the workers and the step log no more often with a made review than with a plan-made one', async () => {
  const { RUN, PLAN, task, work, idle, store } = require('./policy-multi-env.cjs');
  const filler = () => Array.from({ length: 196 }, (_, i) => task(`t${i}`, { state: 'open' }));
  const reads = (s) => s.calls.reduce((m, c) => (['task.list', 'worker.list', 'policy.list', 'integration.list', 'run.get'].includes(c.m) ? { ...m, [c.m]: (m[c.m] || 0) + 1 } : m), {});
  const open2 = () => task('B', { policy: { review: { worker: 'rv' } }, policy_rev: 1 });
  const A = () => work('A', null);
  const B = () => work('B', null);
  const plan = store({ tasks: [...filler(), A(), B()] }); // the plan's own reviews: one per work
  await plan.exec().tick();
  const R = task('R', { depends_on: ['A', 'B'], acceptance: { verdict: true }, spec: 'review', policy: { review: { worker: 'rv' } }, policy_rev: 1 });
  const made = store({ tasks: [...filler(), A(), B(), R] }); // one made review over both
  await made.exec().tick();
  const p = reads(plan); const m = reads(made);
  console.log(`reads for a ${plan.tasks.length}-task pass, plan-made reviews (2 steps): ${JSON.stringify(p)}; one made review (1 step): ${JSON.stringify(m)}`);
  for (const k of Object.keys(m)) assert.ok(m[k] <= p[k], `${k}: ${m[k]} reads with a made review, ${p[k]} with the plan's two reviews`);
  assert.ok(m['task.list'] <= 1 + 2 * 1, 'the pass reads the list once, and each step twice (its recheck after the claim, and its own read), as a plan-made review step does');
  assert.ok(p['task.list'] <= 1 + 2 * 2);
  const A2 = () => work('A', null, { policy: { ...PLAN, review: null } });
  const waiting = store({ tasks: [...filler(), A2(), open2(), R] }); // B is not done: the made review is not due, and the pass costs what a pass with nothing due costs
  await waiting.exec().tick();
  const none = store({ tasks: [...filler(), A2(), open2()] });
  await none.exec().tick();
  assert.strictEqual(reads(waiting)['task.list'], 1);
  assert.strictEqual(reads(waiting)['worker.list'] || 0, reads(none)['worker.list'] || 0, 'no worker read for a review that is not due');
  assert.ok(RUN && idle);
});
