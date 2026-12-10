'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-floor.test.cjs — a plan that lists reviewers never merges a work on FEWER reviews than it lists. The REAL core and executor: the sequences in which an entry
// ended without a live review (a failed spawn, a builder named as a reviewer, a worker the operator stopped, a review the orchestrator cancelled, a label that resolves to a worker
// another entry already names) behave as a single step does: nothing is retaken under the ended claim, an amend takes the entry again, and the work does not merge on the others.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { env, workDone, stepRows, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const HOLDS = { verdict: 'holds', summary: 'fine', findings: [] };
const SPAWN = { spawn: { agent_type: 'reviewer' } };
const LIST = { review: [{ worker: 'rv1' }, { worker: 'rv2' }], ...REST };
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const holderOf = (e, id) => { const r = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return r ? r.holder : null; };
const liveReviews = async (e, id) => (await tasksNow(e)).filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(id));
const workNow = async (e, id) => (await tasksNow(e)).find((t) => t.id === id);
const merged = async (e, id) => ((await workNow(e, id)).integration || {}).state === 'merged';
async function judge(e, review, rv, tree) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, rv, `${review} is held by ${rv}`);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result: HOLDS });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
// Every unanswered review of the work is held by a reviewer: they all hold.
async function holdAll(e, id, tree) { for (const r of await liveReviews(e, id)) { const h = holderOf(e, r.id); if (h && r.state !== 'done' && !r.results) await judge(e, r.id, h, tree); } }
// The executor with a stub spawn: `fail(a)` true refuses that spawn.
function rig(e, fail = null) {
  const spawned = [];
  const spawnFor = (stepCore) => async (a) => {
    if (fail && fail(a)) throw Object.assign(new Error('spawn refused by the stub'), { code: 'E_SPAWN' });
    spawned.push(a.worker_id);
    await e.worker(a.worker_id, a.worktree);
    await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id });
    return { id: a.worker_id };
  };
  return { x: e.exec({ spawnFor, stopWorker: async () => {} }), spawned };
}
const amend = (e, id, review) => e.orch.task.create({ id, amend: true, policy: { review, ...REST } });
const mergeBlock = async (e, id) => { const tasks = await tasksNow(e); return BG.mergeBlock(tasks.find((t) => t.id === id), { byId: new Map(tasks.map((t) => [t.id, t])), runId: RUN }); };

test('an entry that names the builder is an exception; the amend that replaces it takes the entry again, and the work needs both reviews', async () => {
  const e = await env('floor-builder');
  try {
    const { work, tree } = await workDone(e, { review: [{ worker: 'builder-1' }, { worker: 'rv2' }], ...REST });
    await e.worker('rv2', tree); await e.worker('rv3', tree);
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'exception']], 'the exception halts the work: the other entry waits for the amend');
    assert.deepStrictEqual(names(await x.tick()), [], 'nothing retakes the ended claim');
    await amend(e, work.id, [{ worker: 'rv3' }, { worker: 'rv2' }]);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']], 'the amend takes the failed entry again, as it does a single step');
    assert.deepStrictEqual((await liveReviews(e, work.id)).map((r) => holderOf(e, r.id)).sort(), ['rv2', 'rv3']);
    await judge(e, (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv2').id, 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [], 'one hold is not enough');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    assert.ok(await merged(e, work.id));
  } finally { await e.close(); }
});

test('a spawn that failed is taken again by an amend with the same plan', async () => {
  const e = await env('floor-spawn');
  try {
    const plan = [SPAWN, { worker: 'rv2' }];
    const { work, tree } = await workDone(e, { review: plan, ...REST });
    await e.worker('rv2', tree);
    let n = 0;
    const { x, spawned } = rig(e, () => n++ === 0);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'exception']]);
    await amend(e, work.id, plan);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
    assert.strictEqual(spawned.length, 1);
    await holdAll(e, work.id, tree);
    assert.strictEqual((await liveReviews(e, work.id)).length, 2);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('an entry whose worker the operator stopped is taken by the amend that names another; the work never merges on the others alone', async () => {
  const e = await env('floor-stopped');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    await e.orch.worker.write({ id: 'rv1', substrate: 'claude-code', pid: null, state: 'stopped', session_id: 's-rv1', last_event_at: Date.now(), stopped_by: 'operator', worktree: tree });
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'exception']]);
    await amend(e, work.id, [{ worker: 'rv3' }, { worker: 'rv2' }]);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
    await judge(e, (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv2').id, 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [], 'rv2 alone holds: the work is not merged');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('a cancelled plan review stands for no entry: the work does not merge on the other one, and the amend makes it again', async () => {
  const e = await env('floor-cancel');
  try {
    const { work, tree } = await workDone(e, LIST);
    await e.worker('rv1', tree); await e.worker('rv2', tree);
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
    const r1 = (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv1');
    await e.orch.task.cancel({ task_id: r1.id, reason: 'test' });
    await holdAll(e, work.id, tree);
    for (let n = 0; n < 2; n++) assert.deepStrictEqual(names(await x.tick()), [], 'a single step stalls the same way: nothing merges, nothing is taken under the ended claim');
    assert.strictEqual(await merged(e, work.id), false);
    assert.strictEqual((await mergeBlock(e, work.id)).code, 'reviews_short');
    await amend(e, work.id, LIST.review);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done']], 'the amend takes the cancelled entry again');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('a single review cancelled and the plan then amended to a list: the list asks for its own reviews', async () => {
  const e = await env('floor-single-cancel');
  try {
    const { work, tree } = await workDone(e, { review: { worker: 'rv1' }, ...REST });
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done']]);
    await e.orch.task.cancel({ task_id: (await liveReviews(e, work.id))[0].id, reason: 'test' });
    assert.deepStrictEqual(names(await x.tick()), [], 'a single step stalls: not merged');
    await amend(e, work.id, [{ worker: 'rv2' }, { worker: 'rv3' }]);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']], 'a cancelled review serves no entry of the new list');
    await judge(e, (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv3').id, 'rv3', tree);
    assert.deepStrictEqual(names(await x.tick()), [], 'one hold of two');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('a list whose label already has its reviewer, and another entry names that worker, is refused at the create and at the amend', async () => {
  const e = await env('floor-share-refuse');
  try {
    const a = await workDone(e, { review: { spawn: { agent_type: 'reviewer', worker_id: 'rvS' }, share: 'L' }, ...REST }, { builder: 'builder-a', label: 'a' });
    const { x } = rig(e);
    await x.tick();
    const bad = [{ worker: 'rvS' }, { ...SPAWN, share: 'L' }];
    await assert.rejects(() => e.orch.task.create({ spec: 'w2', policy: { review: bad, ...REST } }), /share L is already served by rvS, whom policy\.review\[0\] names/);
    const ok = await e.orch.task.create({ spec: 'w3', policy: { review: [{ worker: 'rvT' }, { ...SPAWN, share: 'L' }], ...REST } });
    await assert.rejects(() => amend(e, ok.id, bad), /already served by rvS/);
    assert.ok(a.work.id);
  } finally { await e.close(); }
});

test('a review the orchestrator made for an unlisted reviewer is an extra one in every order: no entry is displaced, no row is written, the work needs three holds', async () => {
  for (const before of [true, false]) {
    const e = await env(`floor-extra-${before ? 'before' : 'after'}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
      const { x } = rig(e);
      const makeHand = async () => { const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } }); await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv3' }); };
      if (before) await makeHand();
      assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']], 'both listed entries review');
      if (!before) await makeHand();
      assert.deepStrictEqual(names(await x.tick()), [], 'nothing else is made');
      assert.ok(!stepRows(e).some((s) => s.outcome === 'superseded'), 'no displacement row, whatever the order or the revision');
      await e.orch.task.create({ id: work.id, amend: true, policy: { review: LIST.review, ...REST, integrate: null } });
      await e.orch.task.create({ id: work.id, amend: true, policy: LIST });
      assert.ok(!stepRows(e).some((s) => s.outcome === 'superseded'), 'nor one per plan revision');
      assert.strictEqual((await liveReviews(e, work.id)).length, 3);
      const holding = (await liveReviews(e, work.id)).filter((r) => holderOf(e, r.id) !== 'rv3');
      for (const r of holding) await judge(e, r.id, holderOf(e, r.id), tree);
      assert.deepStrictEqual(names(await x.tick()), [], 'two listed holds and an extra review still unanswered: not held');
      await holdAll(e, work.id, tree);
      assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    } finally { await e.close(); }
  }
});

test('an extra review by an unlisted reviewer never fills a listed entry that has none: the floor stays short', async () => {
  const e = await env('floor-extra-short');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    await e.orch.worker.write({ id: 'rv2', substrate: 'claude-code', pid: null, state: 'stopped', session_id: 's-rv2', last_event_at: Date.now(), stopped_by: 'operator', worktree: tree });
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv3' });
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'exception']], 'rv1 reviews, rv2 was stopped by the operator');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), []);
    assert.strictEqual((await mergeBlock(e, work.id)).code, 'reviews_short', 'rv1 and the extra rv3 hold, and rv2\'s entry has no review');
    assert.strictEqual(await merged(e, work.id), false);
  } finally { await e.close(); }
});

test('a review made by a listed reviewer by hand is that reviewer\'s own entry: no duplicate review, no extra', async () => {
  const e = await env('floor-own');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2']) await e.worker(w, tree);
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv2' });
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done']], 'only rv1\'s entry is made');
    assert.strictEqual((await liveReviews(e, work.id)).length, 2);
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('a hand review does not displace an entry that its own step already reviews', async () => {
  const e = await env('floor-hand-after');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    const { x } = rig(e);
    await x.tick();
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv3' });
    assert.deepStrictEqual(names(await x.tick()), [], 'no step, no row: both entries have their reviews');
    assert.strictEqual((await liveReviews(e, work.id)).length, 3);
  } finally { await e.close(); }
});

test('agents.reviewers counts the entry no review serves when a hand review is held by a later entry\'s worker', async () => {
  const e = await env('floor-agents');
  try {
    const { work, tree } = await workDone(e, { review: { worker: 'rv9' }, fix: 'builder' });
    await e.worker('rv2', tree);
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv2' });
    const plan = { review: [SPAWN, { worker: 'rv2' }], ...REST };
    const real = await e.orch.task.create({ id: work.id, amend: true, policy: plan });
    assert.strictEqual(real.agents.reviewers, 1, 'the spawned entry has no review: rv2\'s review serves rv2\'s entry');
    const { x, spawned } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done']]);
    assert.strictEqual(spawned.length, 1, 'and the next pass spawns exactly that one');
    await e.worker('rv3', tree);
    const extra = await e.orch.task.create({ spec: 'another review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: extra.id, worker_id: 'rv3' });
    const again = await e.orch.task.create({ id: work.id, amend: true, policy: { review: [SPAWN, { worker: 'rv2' }], ...REST, integrate: null } });
    assert.strictEqual(again.agents.reviewers, 0, 'the spawned entry\'s own review stands for it, and an extra review by rv3 stands for no entry');
    const fresh = await workDone(e, { review: [SPAWN, { worker: 'rv2' }], ...REST }, { builder: 'builder-2', label: 'b' });
    const hand3 = await e.orch.task.create({ spec: 'third', depends_on: [fresh.work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand3.id, worker_id: 'rv3' });
    const amended = await e.orch.task.create({ id: fresh.work.id, amend: true, policy: { review: [SPAWN, { worker: 'rv2' }], ...REST, integrate: null } });
    assert.strictEqual(amended.agents.reviewers, 1, 'an extra review by an unlisted reviewer does not serve the spawning entry');
  } finally { await e.close(); }
});

test('review_notice says the same truth in both orders: the hand review is an additional one and the work needs one more', async () => {
  for (const before of [true, false]) {
    const e = await env(`floor-notice-${before}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
      const { x } = rig(e);
      if (!before) assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
      const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
      if (before) assert.match(hand.review_notice, /plan lists 2 reviewers \(rv1, rv2\): this review is an additional one, so the work needs 3 reviews to hold \(2 if you assign it to rv1 or rv2, whose entry it then fills\)$/);
      else assert.match(hand.review_notice, /plan lists 2 reviewers \(rv1, rv2\): this review is an additional one, so the work needs 3 reviews to hold$/, 'both entries are served: assigning it to a listed reviewer fills nothing, so no such clause');
      assert.doesNotMatch(hand.review_notice, /stands for the entry|does not review|takes the place/);
    } finally { await e.close(); }
  }
});

const PW = require('../../src/run/policy-wakes.cjs');
const exceptionsOf = async (e) => PW.derive({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });

test('an entry whose review the operator cancelled is an exception the orchestrator is woken for, lifted by an amend; one the orchestrator cancelled itself is as quiet as a single step\'s', async () => {
  for (const [who, loud] of [['op', true], ['orch', false]]) {
    const e = await env(`floor-cancel-wake-${who}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      await e.worker('rv1', tree); await e.worker('rv2', tree);
      const { x } = rig(e);
      await x.tick();
      assert.deepStrictEqual(await exceptionsOf(e), [], 'nothing before the cancel');
      const r1 = (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv1');
      await (who === 'op' ? e.op : e.orch).task.cancel({ task_id: r1.id, reason: 'test' });
      const ex = (await exceptionsOf(e)).filter((d) => d.task_id === work.id);
      if (!loud) { assert.deepStrictEqual(ex, [], 'the orchestrator knows what it cancelled'); continue; }
      assert.strictEqual(ex.length, 1);
      assert.strictEqual(ex[0].exception, 'E8');
      assert.strictEqual(ex[0].lifted, false);
      assert.match(ex[0].detail.error, /entry 0's review .* was cancelled by the operator: amend the plan's review list or make the review/);
      assert.match(PW.wakeOf(ex[0]).text, /[Ee]ntry 0/, 'and the wake line names the entry');
      assert.ok(PW.haltedIds(ex, await tasksNow(e)).has(work.id), 'the work is halted');
      await amend(e, work.id, LIST.review);
      const after = (await exceptionsOf(e)).filter((d) => d.task_id === work.id);
      assert.ok(after.every((d) => d.lifted === true), 'the amend lifts it');
      assert.deepStrictEqual(names(await x.tick()), [['review', 'done']], 'and takes the cancelled entry again');
    } finally { await e.close(); }
  }
});

test('a single step\'s cancelled review is silent on the line: the panel\'s orchestrator-cancelled entry matches it', async () => {
  const e = await env('floor-cancel-single');
  try {
    const { work, tree } = await workDone(e, { review: { worker: 'rv1' }, ...REST });
    await e.worker('rv1', tree);
    const { x } = rig(e);
    await x.tick();
    await e.orch.task.cancel({ task_id: (await liveReviews(e, work.id))[0].id, reason: 'test' });
    assert.deepStrictEqual(await exceptionsOf(e), []);
    assert.strictEqual((await mergeBlock(e, work.id)).code, 'awaiting_review');
  } finally { await e.close(); }
});
