'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-keys.test.cjs — a plan that lists several reviewers: a review the orchestrator made stands for at most ONE entry, an entry that spawns is not spawned
// again when the work's row moves, a follow-up's raiser who is gone is replaced by a live reviewer who is neither the builder nor another raiser (or by an exception that
// leaves no review task behind). The core is the scripted stand-in of policy-multi-env.cjs; the executor and the plan steps are the real ones.

const test = require('node:test');
const assert = require('node:assert');
const { task, by, work, idle, store } = require('./policy-multi-env.cjs');

const LIST = (...entries) => ({ review: entries, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' });
const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);

function rig({ plans, workers = [idle('b1'), idle('rv1'), idle('rv2'), idle('rv3')], extra = [], steps = [] }) {
  const tasks = Object.entries(plans).map(([id, plan]) => work(id, null, { policy: plan, handoff: by('b1'), worktree: { path: `C:/wt/${id}` } })).concat(extra);
  const s = store({ tasks, workers, steps });
  s.spawned = [];
  let n = 0;
  const lease = (id, holder) => { const t = s.tasks.find((x) => x.id === id); t.lease = { id: `L${++n}`, holder, expired: false }; t.state = 'leased'; return t.lease; };
  s.script.create = (a) => {
    const id = `R-${a.depends_on[0]}-${s.tasks.length}`;
    const r = task(id, { state: 'open', depends_on: a.depends_on, acceptance: { verdict: true }, policy_made: true });
    s.tasks.push(r);
    return { id, seq: r.seq };
  };
  s.script.assign = (a) => ({ delivered: { sent: true }, new_lease: lease(a.task_id, a.worker_id) });
  s.spawnFor = () => async (a) => { s.spawned.push(a); s.workers.push({ ...idle(a.worker_id), worktree: a.worktree, agent_type: 'reviewer' }); lease(a.task_id, a.worker_id); return { id: a.worker_id }; };
  s.exec2 = () => s.exec({ spawnFor: s.spawnFor });
  s.by = (id) => s.tasks.find((t) => t.id === id);
  s.reviewsOf = (id) => s.tasks.filter((t) => t.acceptance && t.acceptance.verdict === true && t.depends_on.includes(id));
  return s;
}
const hand = (id, dep, holder) => task(id, { state: 'leased', depends_on: [dep], acceptance: { verdict: true }, lease: holder ? { id: `H-${id}`, holder, expired: false } : null });

test('an orchestrator review by one of the plan\'s reviewers stands for that entry only: the other entry still reviews', async () => {
  const s = rig({ plans: { W: LIST({ worker: 'rv1' }, { worker: 'rv2' }) }, extra: [hand('H', 'W', 'rv2')] });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out), [['review', 'W', 'done']], 'one step: the hand-made review is rv2\'s entry');
  const mine = s.reviewsOf('W');
  assert.strictEqual(mine.length, 2, 'two reviews must hold, as the plan says');
  assert.deepStrictEqual(mine.map((r) => (r.lease || {}).holder).sort(), ['rv1', 'rv2']);
  assert.deepStrictEqual(pairs(await s.exec2().tick()), [], 'and no third');
});

test('an orchestrator review by someone else (or by nobody yet) is an extra one: it takes no entry, both entries review', async () => {
  for (const holder of ['rv3', null]) {
    const s = rig({ plans: { W: LIST({ worker: 'rv1' }, { worker: 'rv2' }) }, extra: [hand('H', 'W', holder)] });
    assert.deepStrictEqual(pairs(await s.exec2().tick()), [['review', 'W', 'done'], ['review', 'W', 'done']], 'no entry is displaced');
    assert.strictEqual(s.reviewsOf('W').length, 3, `holder ${holder}`);
    assert.deepStrictEqual(s.reviewsOf('W').filter((r) => r.policy_made).map((r) => r.lease.holder).sort(), ['rv1', 'rv2'], 'the plan\'s two reviewers review');
  }
});

test('an entry that spawns is not spawned again when the work\'s row moves (an amend with the same plan)', async () => {
  const s = rig({ plans: { W: LIST({ spawn: { agent_type: 'reviewer' } }, { worker: 'rv2' }) } });
  const first = await s.exec2().tick();
  assert.deepStrictEqual(pairs(first).map((p) => p[0]), ['review', 'review']);
  assert.strictEqual(s.spawned.length, 1);
  s.by('W').seq = 99999; // the work's row moves: an amend, a worktree record, a commit record
  assert.deepStrictEqual(pairs(await s.exec2().tick()), [], 'no second reviewer and no third review');
  assert.strictEqual(s.spawned.length, 1);
  assert.strictEqual(s.reviewsOf('W').length, 2);
});

test('a plan amended from one spawning step to a list does not review the first entry again', async () => {
  const s = rig({ plans: { W: { review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder' } } });
  await s.exec2().tick();
  assert.strictEqual(s.spawned.length, 1);
  s.by('W').policy = LIST({ spawn: { agent_type: 'reviewer' } }, { worker: 'rv2' });
  s.by('W').seq = 99999;
  assert.deepStrictEqual(pairs(await s.exec2().tick()), [['review', 'W', 'done']], 'only the new second entry reviews');
  assert.strictEqual(s.spawned.length, 1);
});

// A same-tree follow-up carrying rv1's and rv2's findings, built by b1.
const followUp = (plan) => [
  task('R1', { state: 'done', acceptance: { verdict: true }, depends_on: ['W'], handoff: by('rv1') }),
  task('R2', { state: 'done', acceptance: { verdict: true }, depends_on: ['W'], handoff: by('rv2') }),
  work('FU', null, { policy: plan, handoff: by('b1'), follows_up: { review_id: 'R2', review_ids: ['R2', 'R1'], root: 'W', task_id: 'W' }, worktree: { path: 'C:/wt/FU', inherited_from: 'W' } }),
];

test('a follow-up raiser who is gone is replaced by a live reviewer who is not the builder or another raiser', async () => {
  const stopped = { ...idle('rv1'), state: 'stopped', pid_alive: false, stopped_by: 'operator' };
  const s = rig({ plans: {}, workers: [idle('b1'), stopped, idle('rv2'), idle('rv3')], extra: followUp(LIST({ worker: 'rv1' }, { worker: 'rv2' }, { worker: 'rv3' })) });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out).map((p) => p[2]), ['done', 'done']);
  assert.deepStrictEqual(s.reviewsOf('FU').map((r) => r.lease.holder).sort(), ['rv2', 'rv3'], 'rv2 re-checks its own; rv3 replaces the stopped rv1');
});

test('with no reviewer left to replace a gone raiser the step is an exception and no review task is left unassigned', async () => {
  const stopped = { ...idle('rv1'), state: 'stopped', pid_alive: false, stopped_by: 'operator' };
  const s = rig({ plans: {}, workers: [idle('b1'), stopped, idle('rv2')], extra: followUp(LIST({ worker: 'rv1' }, { worker: 'rv2' })) });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out).map((p) => p[2]).sort(), ['done', 'exception']);
  const mine = s.reviewsOf('FU');
  assert.strictEqual(mine.length, 1, 'only rv2\'s review exists');
  assert.ok(mine.every((r) => r.lease && r.lease.holder === 'rv2'), 'and it is assigned');
});

// The raisers of a follow-up are [rv2 (the deciding review's), rv1] and rv2 is gone. Its replacement is a live entry that is neither the builder nor the other raiser, so it is rv3:
// without that exclusion rv1 would be chosen again and the follow-up would be re-checked by one reviewer.
test('a gone raiser is not replaced by another raiser, also when the gone one is the deciding raiser', async () => {
  const stopped = { ...idle('rv2'), state: 'stopped', pid_alive: false, stopped_by: 'operator' };
  const s = rig({ plans: {}, workers: [idle('b1'), idle('rv1'), stopped, idle('rv3')], extra: followUp(LIST({ worker: 'rv1' }, { worker: 'rv2' }, { worker: 'rv3' })) });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out).map((p) => p[2]), ['done', 'done']);
  assert.deepStrictEqual(s.reviewsOf('FU').map((r) => r.lease.holder).sort(), ['rv1', 'rv3'], 'two different reviewers re-check it');
});
