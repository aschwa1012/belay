'use strict';
require('../helpers/tmp.cjs');
// policy-made-review-guards.test.cjs — the refusals around a review the orchestrator made: a review task's policy takes a review step alone (a list is refused too), the
// "could never start" refusal reads state as well as plans and is asked again by a later policy amend, and the E5 wake keeps a count and a pointer when the ids are long.
// Real core for the refusals; the wake text is pure.

const { test: nodeTest } = require('node:test');
const test = nodeTest;
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, workDone, PASS, REST } = require('./policy-review-env.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const MR = require('../../src/run/made-review.cjs');
const RMW = require('../../src/core/review-merge-wait.cjs');

const gtest = guarded(nodeTest);
const NO_REVIEW = { review: null, ...REST };
const reason = (err, r) => err.code === 'E_ARGS' && err.detail && err.detail.reason === r;

gtest('a review task\'s policy takes a review step alone, at create and at amend; a plan with no review step, a null step and a list are as before', async () => {
  const e = await env('made-steps');
  try {
    await e.orch.task.create({ tasks: [{ id: 'x', spec: 'x', acceptance: PASS }, { id: 'y', spec: 'y', acceptance: PASS }] });
    const review = (id, policy) => ({ id, spec: 'review', depends_on: ['x', 'y'], acceptance: { verdict: true }, policy });
    for (const policy of [{ review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' }, { review: { spawn: { agent_type: 'reviewer' } }, integrate: 'on_hold' }, { review: { worker: 'rv' }, build: { worker: 'w1' } }]) {
      await assert.rejects(() => e.orch.task.create(review('r1', policy)), (err) => reason(err, 'review_policy_steps') && /review step alone/.test(err.message) && /Leave .* out or set it to null/.test(err.message), JSON.stringify(policy));
    }
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE id = 'r1'")[0].n, 0, 'nothing was written');
    const ok = await e.orch.task.create(review('r2', { review: { worker: 'rv' }, fix: null, integrate: null }));
    assert.deepStrictEqual([ok.id, ok.policy.review], ['r2', { worker: 'rv' }], 'null steps are no step');
    await e.orch.task.create({ id: 'r3', spec: 'review x', depends_on: ['x'], acceptance: { verdict: true }, policy: { fix: 'builder' } }); // no review step: read as on the line
    await assert.rejects(() => e.orch.task.create({ id: 'r4', spec: 'review x', depends_on: ['x'], acceptance: { verdict: true }, policy: { review: [{ worker: 'rv' }] } }), (err) => err.code === 'E_ARGS' && /must be an object/.test(err.message), 'a list is refused cleanly, not later');
    // The amend asks the same.
    await assert.rejects(() => e.orch.task.create({ id: 'r2', amend: true, policy: { review: { worker: 'rv' }, fix: 'builder' } }), (err) => reason(err, 'review_policy_steps'));
    await assert.rejects(() => e.orch.task.create({ id: 'r2', amend: true, policy: { review: [{ worker: 'rv' }] } }), (err) => err.code === 'E_ARGS' && /must be an object/.test(err.message));
    const amended = await e.orch.task.create({ id: 'r2', amend: true, policy: { review: { worker: 'rv2' } } });
    assert.deepStrictEqual([amended.policy.review, amended.policy_rev], [{ worker: 'rv2' }, 2], 'a review step alone is amended');
    const work = await e.orch.task.create({ id: 'x', amend: true, policy: { review: { worker: 'rv' }, fix: 'builder' } });
    assert.strictEqual(work.policy.fix, 'builder');
  } finally { await e.close(); }
});

gtest('the could-never-start refusal reads state: a dependent that is done, or a predecessor already merged, can start; the remedy does not recommend tree_of', async () => {
  const e = await env('made-state');
  try {
    const built = (id, deps, extra = {}) => ({ id, spec: id, acceptance: PASS, depends_on: deps, policy: { build: { worker: 'w1' }, ...REST, ...extra } });
    const review = (id, deps) => ({ id, spec: 'review', depends_on: deps, acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
    await e.orch.task.create({ tasks: [built('a', []), built('b', ['a'])] });
    await assert.rejects(() => e.orch.task.create(review('r0', ['a', 'b'])), (err) => reason(err, 'review_waits_for_merge') && !/tree_of/.test(err.message) && /build b yourself with task_assign/.test(err.message), 'both open: still refused');
    // a is done and b was handed out by hand (its plan builds, the orchestrator built it anyway) and is done too: a review over both can start now.
    const a = await workDone(e, { build: { worker: 'w1' }, ...NO_REVIEW }, { builder: 'builder-1', label: 'a' });
    const b0 = await e.orch.task.create({ id: 'b2', spec: 'b2', acceptance: PASS, depends_on: [a.work.id], policy: { build: { worker: 'w1' }, ...NO_REVIEW } });
    await assert.rejects(() => e.orch.task.create(review('r1', [a.work.id, b0.id])), (err) => reason(err, 'review_waits_for_merge'), 'b2 is open and waits for the merge of a');
    await workDone(e, null, { builder: 'builder-2', existing: b0, label: 'b2' });
    const ok = await e.orch.task.create(review('r2', [a.work.id, b0.id]));
    assert.strictEqual(ok.id, 'r2', 'both are done: the review can be assigned at once');
  } finally { await e.close(); }
});

test('waitsForMerge: a predecessor already merged and a dependent that is done are no wait; one only handed out still waits', () => {
  const rows = new Map([
    ['a', { id: 'a', state: 'done', policy: { integrate: 'on_hold' }, depends_on: [] }],
    ['b', { id: 'b', state: 'open', policy: { build: { worker: 'w' } }, depends_on: ['a'] }],
    ['c', { id: 'c', state: 'open', policy: { build: { worker: 'w' } }, depends_on: ['b'] }],
  ]);
  const get = (id) => rows.get(id);
  assert.strictEqual(RMW.waitsForMerge(get, 'b', 'a'), true);
  assert.strictEqual(RMW.waitsForMerge(get, 'c', 'a'), true, 'through a chain');
  assert.strictEqual(RMW.waitsForMerge(get, 'b', 'a', () => true), false, 'a is merged');
  assert.strictEqual(RMW.waitsForMerge(get, 'c', 'a', (id) => id === 'a'), false);
  rows.get('b').state = 'assigned';
  assert.strictEqual(RMW.waitsForMerge(get, 'b', 'a'), true, 'b is handed out, not done: its holder can die and it goes back to open');
  rows.get('b').state = 'done';
  assert.strictEqual(RMW.waitsForMerge(get, 'b', 'a'), false, 'b is built');
  assert.strictEqual(RMW.waitsForMerge(get, 'c', 'a'), false, 'the chain\'s middle is built: c waits for b, not for a');
});

gtest('a policy amend that would make an open review over several tasks never start is refused, with the reason and a remedy; nothing changes', async () => {
  const e = await env('made-amend');
  try {
    const built = (id, deps, extra = {}) => ({ id, spec: id, acceptance: PASS, depends_on: deps, policy: { build: { worker: 'w1' }, ...REST, ...extra } });
    await e.orch.task.create({ tasks: [built('a', [], { integrate: null }), built('b', ['a']), built('p', []), { id: 'h', spec: 'h', acceptance: PASS, depends_on: ['p'], policy: { build: null, ...REST } }] });
    await e.orch.task.create({ id: 'r1', spec: 'review', depends_on: ['a', 'b'], acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
    await e.orch.task.create({ id: 'r2', spec: 'review', depends_on: ['p', 'h'], acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
    const revOf = (id) => e.raw('SELECT policy_rev FROM task WHERE id = ? ORDER BY seq DESC LIMIT 1', id)[0].policy_rev;
    // a gains integrate: b is built only after its merge, and its merge waits for r1.
    await assert.rejects(() => e.orch.task.create({ id: 'a', amend: true, policy: { build: { worker: 'w1' }, ...REST } }), (err) => reason(err, 'review_waits_for_merge') && err.detail.merge_of === 'a' && err.detail.waiting === 'b' && /r1/.test(err.message) && /Make one review of each/.test(err.message) && !/tree_of/.test(err.message));
    // h gains a build step: it is then built only after the merge of p.
    await assert.rejects(() => e.orch.task.create({ id: 'h', amend: true, policy: { build: { worker: 'w1' }, ...REST } }), (err) => reason(err, 'review_waits_for_merge') && err.detail.waiting === 'h');
    assert.deepStrictEqual([revOf('a'), revOf('h')], [1, 1], 'neither plan changed');
    // An amend that keeps the review startable is allowed, and so is one when the review is gone.
    const fine = await e.orch.task.create({ id: 'a', amend: true, policy: { build: { worker: 'w1' }, ...REST, integrate: null, fix: null } });
    assert.strictEqual(fine.policy_rev, 2);
    await e.orch.task.cancel({ task_id: 'r1' });
    const after = await e.orch.task.create({ id: 'a', amend: true, policy: { build: { worker: 'w1' }, ...REST } });
    assert.strictEqual(after.policy_rev, 3, 'no open review covers it any more');
  } finally { await e.close(); }
});

const RV = (deps) => ({ spec: 'review', depends_on: deps, acceptance: { verdict: true }, policy: { review: { worker: 'rv' } } });
const planB = (extra = {}) => ({ build: { worker: 'w1' }, review: null, ...REST, ...extra });
const HAND = { build: null, review: null, fix: 'builder', re_review: 'refuter' };

gtest('a chain through an uncovered task: the amend that makes the middle task plan-built is refused, naming the review; a hand-assigned dependent is not a skip', async () => {
  const e = await env('made-chain');
  try {
    // A merges on a hold; B (hand-built) depends on A; C (plan-built) depends on B; the review covers A and C: C waits for B done, B needs A done only. Accepted.
    const a = await workDone(e, { build: null, review: null, ...REST }, { builder: 'builder-1', label: 'a' });
    const b = await e.orch.task.create({ spec: 'b', acceptance: PASS, depends_on: [a.work.id], policy: HAND });
    const c = await e.orch.task.create({ spec: 'c', acceptance: PASS, depends_on: [b.id], policy: planB() });
    const r = await e.orch.task.create(RV([a.work.id, c.id]));
    const revOf = () => e.raw('SELECT policy_rev FROM task WHERE id = ? ORDER BY seq DESC LIMIT 1', b.id)[0].policy_rev;
    await assert.rejects(() => e.orch.task.create({ id: b.id, amend: true, policy: planB() }), (err) => reason(err, 'review_waits_for_merge') && err.detail.merge_of === a.work.id && err.detail.waiting === c.id && err.message.includes(r.id) && /cancel/.test(err.message));
    assert.strictEqual(revOf(), 1, 'the plan did not change');
    const ok = await e.orch.task.create({ id: b.id, amend: true, policy: { ...HAND, integrate: null } });
    assert.strictEqual(ok.policy_rev, 2, 'an amend that adds no build or integrate step is not read against the review');
    // A dependent only handed out is no skip: its holder can die, and it goes back to open under a plan that builds after the merge.
    const a2 = await workDone(e, { build: null, review: null, ...REST }, { builder: 'builder-3', label: 'a2' });
    const b2 = await e.orch.task.create({ spec: 'b2', acceptance: PASS, depends_on: [a2.work.id], policy: planB() });
    await e.worker('builder-2');
    await e.orch.task.assign({ task_id: b2.id, worker_id: 'builder-2' });
    await assert.rejects(() => e.orch.task.create(RV([a2.work.id, b2.id])), (err) => reason(err, 'review_waits_for_merge') && err.detail.waiting === b2.id);
  } finally { await e.close(); }
});

gtest('an amend that does not itself make the wait is not refused when the wait already stood', async () => {
  const e = await env('made-stood');
  try {
    const a = await workDone(e, { build: null, review: null, ...REST }, { builder: 'builder-1', label: 'a' });
    const b = await e.orch.task.create({ spec: 'b', acceptance: PASS, depends_on: [a.work.id], policy: HAND });
    const r = await e.orch.task.create(RV([a.work.id, b.id]));
    // Make the deadlock stand by writing B's plan row directly (the amend would be refused).
    const store = e.orch.owner.engine.store;
    const rows = require('../../src/core/rows.cjs');
    const row = rows.current(store, 'task', b.id);
    rows.append(store, 'task', { ...row, policy: { ...row.policy, build: { worker: 'w1' } }, policy_rev: 2 }, 'test', Date.now());
    const fine = await e.orch.task.create({ id: b.id, amend: true, policy: { ...planB(), fix: null } });
    assert.ok(fine.policy_rev >= 3, 'the wait stood before this amend, so it is accepted; ' + r.id + ' still waits and cancelling it is the way out');
  } finally { await e.close(); }
});

test('the E5 wake keeps a count and a pointer when the ids are long, and whole ids when they fit', () => {
  const uuid = (n) => `${String(n).padStart(8, '0')}-1111-2222-3333-444455556666`;
  const deps = [1, 2, 3, 4, 5, 6, 7].map(uuid);
  const row = (ids, form) => ({ id: uuid(99), depends_on: ids, acceptance: { verdict: true }, policy: { review: { worker: 'rv' } }, results: { checks: [{ kind: 'verdict', executable: false, passed: false, detail: { reason: 'it handed back no verdict', ...(form ? { form } : {}) } }] } });
  const text = (R) => PW.textOf({ exception: 'E5', task_id: R.depends_on[0], trigger: { table: 'task', id: R.id, seq: 123456 }, field: null, detail: { executable: false, failing: [], task: R.id, left_out: MR.leftOut(R) } });
  for (const form of [{ missing: deps.slice(1), unknown: [], bad: [] }, { missing: [], unknown: [], bad: [deps[2]] }, { missing: [], unknown: [deps[3]], bad: [] }, null]) {
    const t = text(row(deps, form));
    assert.ok(Buffer.byteLength(t) <= 221, `${Buffer.byteLength(t)} bytes`);
    assert.match(t, /could not judge: \d\/7 [a-z ]+ \(task_list\)/, `the count and where the list is read survive the cut: ${t}`);
  }
  assert.match(text(row(['A', 'B', 'C'], { missing: ['B', 'C'], unknown: [], bad: [] })), /2\/3 no verdict \(task_list\): "B, C"\./, 'short ids are named whole');
  assert.match(MR.leftOut(row([uuid(1), uuid(2), uuid(3)], { missing: [uuid(2), uuid(3)], unknown: [], bad: [] })), new RegExp(`: ${uuid(2)} and 1 more$`), 'past the room the first id is whole and the rest is counted');
});
