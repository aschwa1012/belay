'use strict';
require('../helpers/tmp.cjs');
// policy-made-review.test.cjs — a review task the orchestrator made, with a `review` step of its own (`policy: { review: ... }` on the review task): belay assigns
// it, or spawns its reviewer, once every task it covers is done, and not before; the claim is on the review's own row; a hand-back with no verdict is asked again once
// and then woken for naming the tasks left out; a review made without a review step stays the orchestrator's, and says so (the blocked line, the notice). The core is the
// scripted stand-in of policy-multi-env.cjs, with the real claim semantics.

const test = require('node:test');
const assert = require('node:assert');
const { due } = require('../../src/run/policy-exec.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const GF = require('../../src/run/gate-facts.cjs');
const MR = require('../../src/run/made-review.cjs');
const { unassignedEvents } = require('../../src/cli/cmd-notices.cjs');
const { RUN, PLAN, task, rel, by, verdict, work, idle, store } = require('./policy-multi-env.cjs');

const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);
const made = (id, deps, review, over = {}) => task(id, { depends_on: deps, acceptance: { verdict: true }, spec: `Review ${deps.join(' and ')}.`, policy: { review }, policy_rev: 1, ...over });
const open = (id, over = {}) => task(id, { policy: PLAN, policy_rev: 1, worktree: { path: `/t/${id}` }, ...over });

test('assigned to the named worker when every covered task is done, and not before; the claim is on the review\'s own row; no review task is made', async () => {
  const A = work('A', null);
  const B = open('B');
  const R = made('R', ['A', 'B'], { worker: 'rv' });
  const s = store({ tasks: [A, B, R] });
  const e = s.exec();
  assert.deepStrictEqual((await e.tick()).steps, [], 'B is not done: nothing is due, and the plan makes no review of A (R is one)');
  Object.assign(B, { state: 'done', handoff: by('b2'), results: rel() });
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R', 'done']], JSON.stringify(s.exceptions()));
  const claim = s.calls.find((c) => c.m === 'policy.claim');
  assert.deepStrictEqual(claim.args.trigger, { table: 'task', id: 'R', seq: R.seq });
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'R', worker_id: 'rv' }]);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.create').length, 0, 'the review exists: nothing is created');
  assert.deepStrictEqual((await e.tick()).steps, [], 'taken once');
  s.noneStarted();
});

test('a named worker busy with another task is waited for, and the review is assigned once it is free', async () => {
  const A = work('A', null);
  const R = made('R', ['A'], { worker: 'rv' });
  const X = task('X', { state: 'assigned', lease: { holder: 'rv', expired: false } });
  const s = store({ tasks: [A, R, X] });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R', 'skipped']]);
  assert.match(s.rows[0].error, /^E_NOT_NOW: waiting for reviewer rv, busy with task X/);
  X.lease = null; X.state = 'done';
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R', 'done']]);
  assert.strictEqual(s.rows.length, 1, 'the same claim is reopened, not a second one');
});

test('a worker belay stopped is brought back; one the operator stopped is an exception that names the way on', async () => {
  const A = work('A', null);
  const R = made('R', ['A'], { worker: 'rv' });
  const s = store({ tasks: [A, R], workers: [idle('b1'), { id: 'rv', state: 'stopped', stopped_by: 'operator', substrate: 'claude-code', pid_alive: false }] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(pairs(out), [['review', 'R', 'exception']]);
  assert.match(s.rows[0].error, /stopped by operator; worker_restart it or task_assign/);
  // The orchestrator amends the review to name another worker: a new row version is a new trigger, so the step is taken again (an exception does not strand it).
  s.workers.push(idle('rv2'));
  Object.assign(R, { seq: R.seq + 10, policy_rev: 2, policy: { review: { worker: 'rv2' } }, written_by: 'orchestrator', written_at: Date.now() + 5000 });
  assert.deepStrictEqual(pairs(await s.exec().tick()), [['review', 'R', 'done']]);
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'R', worker_id: 'rv2' }]);
});

test('a spawned reviewer starts in the first covered task\'s tree and takes the review under the claim', async () => {
  const A = work('A', null, { worktree: { path: '/t/A' } });
  const B = work('B', null, { worktree: { path: '/t/B' } });
  const R = made('R', ['A', 'B'], { spawn: { agent_type: 'reviewer' } });
  const s = store({ tasks: [A, B, R] });
  const spawned = [];
  const spawnFor = () => async (a) => { spawned.push(a); R.lease = { id: 'L9', holder: a.worker_id, expired: false }; R.state = 'assigned'; return { id: a.worker_id }; };
  const out = await s.exec({ spawnFor }).tick();
  assert.deepStrictEqual(pairs(out), [['review', 'R', 'done']], JSON.stringify(s.exceptions()));
  assert.strictEqual(spawned.length, 1);
  assert.deepStrictEqual({ ...spawned[0], worker_id: undefined }, { substrate: 'claude-code', worktree: '/t/A', task_id: 'R', agent_type: 'reviewer', worker_id: undefined });
  assert.match(spawned[0].worker_id, /^rev-/);
});

test('a spawn with no belay tree among the covered tasks is an exception that names the way on, and writes nothing', async () => {
  const A = work('A', null, { worktree: null });
  const R = made('R', ['A'], { spawn: { agent_type: 'reviewer' } });
  const s = store({ tasks: [A, R] });
  const out = await s.exec({ spawnFor: () => async () => { throw new Error('not spawned'); } }).tick();
  assert.deepStrictEqual(pairs(out), [['review', 'R', 'exception']]);
  assert.match(s.rows[0].error, /none of the tasks R judges has a belay worktree.*name a worker with review: \{ worker \} instead/);
});

test('share: two made reviews with one label use ONE spawned reviewer, the second handed to it once it exists', async () => {
  const A = work('A', null, { worktree: { path: '/t/A' } });
  const B = work('B', null, { worktree: { path: '/t/B' } });
  const R1 = made('R1', ['A'], { spawn: { agent_type: 'reviewer' }, share: 'api' });
  const R2 = made('R2', ['B'], { spawn: { agent_type: 'reviewer' }, share: 'api' });
  const s = store({ tasks: [A, B, R1, R2] });
  const spawned = [];
  const spawnFor = () => async (a) => { spawned.push(a); R1.lease = { id: 'L1', holder: a.worker_id, expired: false }; R1.state = 'assigned'; s.workers.push(idle(a.worker_id)); return { id: a.worker_id }; };
  const e = s.exec({ spawnFor });
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R1', 'done']], 'only the lowest review spawns the label\'s reviewer');
  assert.strictEqual(s.rows[0].share, 'api');
  R1.lease = null; R1.state = 'released'; // the reviewer is free again
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R2', 'done']]);
  assert.strictEqual(spawned.length, 1, 'one reviewer for the label');
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'R2', worker_id: spawned[0].worker_id }]);
});

test('a reviewer spawned for a made review is kept while any covered work is unfinished, and stopped once every one is', async () => {
  const plan = { review: null, fix: 'builder', re_review: 'refuter' }; // no integrate: a work is finished when its review holds
  const A = work('A', null, { policy: plan, worktree: { path: '/t/A' } });
  const B = work('B', null, { policy: plan, worktree: { path: '/t/B' } });
  const R = made('R', ['A', 'B'], { spawn: { agent_type: 'reviewer' } });
  const s = store({ tasks: [A, B, R] });
  const stopped = [];
  let rev = null;
  const spawnFor = () => async (a) => { rev = a.worker_id; R.lease = { id: 'L9', holder: a.worker_id, expired: false }; R.state = 'assigned'; s.workers.push(idle(a.worker_id)); return { id: a.worker_id }; };
  const e = s.exec({ spawnFor, stopWorker: async (id) => { stopped.push(id); } });
  await e.tick();
  assert.ok(rev);
  R.lease = null; R.state = 'released'; // it handed back
  Object.assign(A, { review: { state: 'holds', review_id: 'R' } });
  await e.tick();
  assert.deepStrictEqual(stopped, [], 'B is not finished: its re-review would go to this reviewer');
  Object.assign(B, { review: { state: 'holds', review_id: 'R' } });
  await e.tick();
  assert.deepStrictEqual(stopped, [rev], 'both are finished: the reviewer is closed once');
});

test('a review the dead reviewer left open is not handed out again by the step: the relaunch owns it', async () => {
  const A = work('A', null);
  const R = made('R', ['A'], { worker: 'rv' });
  const s = store({ tasks: [A, R] });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'R', 'done']]);
  R.seq += 1; R.lease = null; R.state = 'open'; // the worker died: the core put the task back, a new row version
  s.workers.find((w) => w.id === 'rv').state = 'dead';
  const now = due({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows, workers: s.workers });
  assert.deepStrictEqual(now.filter((d) => d.step === 'review'), []);
  assert.deepStrictEqual(now.map((d) => [d.step, d.task_id, d.worker]), [['relaunch', 'R', 'rv']], 'the plan\'s relaunch brings the reviewer back, once');
});

test('no verdict, or an invalid per-task form: asked again once, then the wake names the tasks left out (E5)', async () => {
  const A = work('A', null);
  const B = work('B', null);
  const bad = { kind: 'verdict', executable: false, passed: false, detail: { reason: 'result.verdicts must name each task under review once; it has no verdict for B, so those tasks are not judged', form: { missing: ['B'], unknown: [], bad: [] } } };
  const R = made('R', ['A', 'B'], { worker: 'rv' }, { state: 'released', handoff: by('rv'), results: rel({ passed: false, executable: false, checks: [bad] }) });
  const s = store({ tasks: [A, B, R] });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['reask', 'R', 'done']], JSON.stringify(s.rows));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args.task_id), ['R']);
  assert.deepStrictEqual((await e.tick()).steps, [], 'once');
  const ex = PW.derive({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows, rounds: { caps: {} }, failures: [] }).filter((x) => x.exception === 'E5');
  assert.strictEqual(ex.length, 1);
  assert.match(PW.textOf(ex[0]), /could not judge: 1\/2 no verdict \(task_list\): B/);
});

test('a review made WITHOUT a review step is not driven: task_list says so at once, and belay notices says so once it has waited', async () => {
  const A = work('A', null, { written_at: 1000, results: rel({ evaluated_at: 1000 }) });
  const B = work('B', null, { written_at: 1000, results: rel({ evaluated_at: 1000 }) });
  const R = task('R', { depends_on: ['A', 'B'], acceptance: { verdict: true }, spec: 'Review.', written_at: 2000 });
  const s = store({ tasks: [A, B, R] });
  assert.deepStrictEqual((await s.exec().tick()).steps, [], 'no step: the review is the orchestrator\'s to hand out');
  const light = { runId: RUN, run: { id: RUN }, tasks: s.tasks, integrations: [], steps: s.rows, failures: [], now: 5000, rounds: { caps: {} } };
  const b = GF.blockedBy(light).get('R');
  assert.deepStrictEqual({ for: b.for, code: b.code }, { for: 'assign', code: 'review_unassigned' });
  assert.match(b.text, /every task it judges is done and no worker holds it/);
  assert.deepStrictEqual(unassignedEvents(s.tasks, RUN, 2000 + 10 * 60000), [], 'not yet: the long-wait threshold is 30 minutes');
  const ev = unassignedEvents(s.tasks, RUN, 2000 + 31 * 60000);
  assert.deepStrictEqual(ev.map((x) => [x.kind, x.task_id, x.covers]), [['review_unassigned', 'R', ['A', 'B']]]);
  R.lease = { id: 'L1', holder: 'rv', expired: false }; R.state = 'assigned';
  assert.deepStrictEqual(unassignedEvents(s.tasks, RUN, 2000 + 31 * 60000), [], 'gone once a worker holds it');
  assert.strictEqual(MR.unassigned(task('P', { depends_on: ['A'], acceptance: { verdict: true }, policy_made: true }), new Map(s.tasks.map((t) => [t.id, t]))), null, 'a review a plan step made is the plan\'s, not unassigned');
});

test('a made review with a step shows what it waits for in task_list', async () => {
  const A = work('A', null);
  const B = open('B');
  const R = made('R', ['A', 'B'], { worker: 'rv' });
  const s = store({ tasks: [A, B, R] });
  const light = { runId: RUN, run: { id: RUN }, tasks: s.tasks, integrations: [], steps: s.rows, failures: [], now: 5000, rounds: { caps: {} } };
  assert.match(GF.blockedBy(light).get('R').text, /waiting for task B to be done/);
  Object.assign(B, { state: 'done', handoff: by('b2'), results: rel() });
  assert.strictEqual(GF.blockedBy(light).get('R').code, 'ready');
});

test('the covered works follow their own plans from a made review: A merges, B gets one fix to its builder, and rv re-reviews it', async () => {
  const { review, refuted: refutedOf, holds: holdsOf } = require('./policy-multi-env.cjs');
  const A = work('A', holdsOf('R'), { handoff: by('b1') });
  const B = work('B', refutedOf('R'), { handoff: by('b2') });
  const R = review('R', ['A', 'B']);
  Object.assign(R, { policy: { review: { worker: 'rv' } }, policy_rev: 1 });
  const s = store({ tasks: [A, B, R] });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()).sort(), [['fix', 'B', 'done'], ['integrate', 'A', 'done']].sort(), JSON.stringify(s.exceptions()));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').map((c) => c.args), [{ review_id: 'R', repairs: 'B' }]);
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'F-B', worker_id: 'b2' }], 'the fix goes to the builder of B');
  const FB = task('F-B', { state: 'done', repairs: 'B', depends_on: ['B'], answers: ['R'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  s.tasks.push(FB);
  const reviews = due({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows, workers: s.workers }).filter((d) => d.step === 're_review');
  assert.deepStrictEqual(reviews.map((d) => [d.task_id, d.worker, d.review_id]), [['B', 'rv', 'R']], 'the refuter re-reviews the fix');
});

test('the figures: the verdict helpers read an overall and a per-task verdict as before (the helper is unchanged for plan-made reviews)', () => {
  assert.strictEqual(MR.isMade(task('P', { acceptance: { verdict: true }, policy: null })), false);
  assert.strictEqual(MR.isMade(task('P', { acceptance: { verdict: true }, policy_made: true, policy: { review: { worker: 'x' } } })), false);
  assert.strictEqual(MR.isMade(made('R', ['A'], { worker: 'rv' })), true);
  assert.ok(verdict(true));
});
