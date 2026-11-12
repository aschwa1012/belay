'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-made.test.cjs — a plan that lists reviewers, and a review the orchestrator made with a review step of its own. The REAL core and executor. A review task names ONE
// reviewer (a list is refused at create and at amend); a made review of a work whose plan lists reviewers is an EXTRA review unless its reviewer is one the list names, in which case it serves
// that entry, whether belay hands it out in the same pass as the entries or after them; the floor counts it as it counts a hand review; a made review over several works counts for each.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { env, workDone, stepRows, tasksNow, RUN, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const HOLDS = { verdict: 'holds', summary: 'fine', findings: [] };
const SPAWN = { agent_type: 'reviewer' };
const LIST = { review: [{ worker: 'rv1' }, { worker: 'rv2' }], ...REST };
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const holderOf = (e, id) => { const r = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return r ? r.holder : null; };
const liveReviews = async (e, id) => (await tasksNow(e)).filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(id));
const merged = async (e, id) => (((await tasksNow(e)).find((t) => t.id === id)).integration || {}).state === 'merged';
const mergeBlock = async (e, id) => { const tasks = await tasksNow(e); return BG.mergeBlock(tasks.find((t) => t.id === id), { byId: new Map(tasks.map((t) => [t.id, t])), runId: RUN }); };
const made = (e, deps, review, extra = {}) => e.orch.task.create({ spec: `review ${deps.join(' and ')}`, depends_on: deps, acceptance: { verdict: true }, policy: { review }, ...extra });
// A review's hand-back: `result` is one verdict, or a verdict for each task a review over several tasks covers.
async function judge(e, review, rv, tree, result = HOLDS) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
function rig(e) {
  const spawned = [];
  const spawnFor = (stepCore) => async (a) => { spawned.push(a.worker_id); await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
  return { x: e.exec({ spawnFor, stopWorker: async () => {} }), spawned };
}
async function holdAll(e, id, tree) { for (const r of await liveReviews(e, id)) { const h = holderOf(e, r.id); if (h && r.state !== 'done' && !r.results) await judge(e, r.id, h, tree); } }

test('a review task\'s policy takes one reviewer: a list is refused at create and at amend with the remedy, a list of one too, and nothing is written', async () => {
  const e = await env('made-list-refused');
  try {
    const { work } = await workDone(e, LIST);
    const refused = (err) => err.code === 'E_ARGS' && /must be an object/.test(err.message) && /a list of reviewers goes on the plan of the work it judges/.test(err.message) && err.detail.reason === 'review_policy_list';
    for (const list of [[{ worker: 'rv3' }, { worker: 'rv4' }], [{ worker: 'rv3' }]]) {
      await assert.rejects(() => made(e, [work.id], list, { id: 'r-list' }), refused, JSON.stringify(list));
    }
    assert.strictEqual(e.raw("SELECT COUNT(*) AS n FROM task WHERE id = 'r-list'")[0].n, 0, 'nothing was written');
    const ok = await made(e, [work.id], { worker: 'rv3' }, { id: 'r-ok' });
    await assert.rejects(() => e.orch.task.create({ id: ok.id, amend: true, policy: { review: [{ worker: 'rv3' }, { worker: 'rv4' }] } }), refused);
    await assert.rejects(() => e.orch.task.create({ id: ok.id, amend: true, policy: { review: [{ worker: 'rv3' }] } }), refused);
    assert.deepStrictEqual((await tasksNow(e)).find((t) => t.id === ok.id).policy.review, { worker: 'rv3' }, 'the review is as it was made');
    // The work's own plan still takes the list, at create and at amend.
    assert.ok((await e.orch.task.create({ id: work.id, amend: true, policy: { review: [{ worker: 'rv4' }, { worker: 'rv5' }], ...REST } })).policy.review.length === 2);
  } finally { await e.close(); }
});

test('a made review by an unlisted reviewer, handed out in the same pass as the entries or after them, is an extra review: three reviews, three holds, the floor counts it as a hand review', async () => {
  for (const before of [true, false]) {
    const e = await env(`made-extra-${before ? 'same' : 'after'}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
      const { x } = rig(e);
      if (!before) assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
      await made(e, [work.id], { worker: 'rv3' });
      const out = await x.tick();
      assert.deepStrictEqual(names(out).filter((s) => s[0] === 'review'), before ? [['review', 'done'], ['review', 'done'], ['review', 'done']] : [['review', 'done']], 'both entries review, and the made review is handed out besides');
      assert.deepStrictEqual((await liveReviews(e, work.id)).map((r) => holderOf(e, r.id)).sort(), ['rv1', 'rv2', 'rv3']);
      assert.ok(!stepRows(e).some((s) => s.outcome === 'superseded'), 'no entry is displaced');
      for (const r of (await liveReviews(e, work.id)).filter((r) => holderOf(e, r.id) !== 'rv3')) await judge(e, r.id, holderOf(e, r.id), tree);
      assert.deepStrictEqual(names(await x.tick()), [], 'two listed holds and the made review unanswered: the work is not held');
      assert.strictEqual(await merged(e, work.id), false);
      await holdAll(e, work.id, tree);
      assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    } finally { await e.close(); }
  }
});

test('a made review by an unlisted reviewer never fills a listed entry that has none: the floor stays short', async () => {
  const e = await env('made-extra-short');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    await e.orch.worker.write({ id: 'rv2', substrate: 'claude-code', pid: null, state: 'stopped', session_id: 's-rv2', last_event_at: Date.now(), stopped_by: 'operator', worktree: tree });
    await made(e, [work.id], { worker: 'rv3' });
    const { x } = rig(e);
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'exception'], ['review', 'done']], 'rv1 reviews, rv2 was stopped, the made review is handed to rv3');
    await holdAll(e, work.id, tree);
    assert.deepStrictEqual(names(await x.tick()), []);
    assert.strictEqual((await mergeBlock(e, work.id)).code, 'reviews_short', 'rv1 and the extra rv3 hold, rv2\'s entry has no review');
    assert.strictEqual(await merged(e, work.id), false);
  } finally { await e.close(); }
});

test('a made review by a listed reviewer serves that reviewer\'s entry, in the same pass as the entries or after them: no duplicate review, two holds merge', async () => {
  for (const before of [true, false]) {
    const e = await env(`made-own-${before ? 'same' : 'after'}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      for (const w of ['rv1', 'rv2']) await e.worker(w, tree);
      const { x } = rig(e);
      if (before) {
        const R = await made(e, [work.id], { worker: 'rv1' });
        assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']], 'the made review is handed to rv1 and rv2\'s entry reviews; rv1\'s entry makes none');
        assert.strictEqual(holderOf(e, R.id), 'rv1');
      } else {
        // rv1's entry reviewed first and answered; the made review then names the same worker: the entry is not made again, and the work needs the made review's answer too.
        assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done']]);
        await judge(e, (await liveReviews(e, work.id)).find((r) => holderOf(e, r.id) === 'rv1').id, 'rv1', tree);
        await made(e, [work.id], { worker: 'rv1' });
        assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'review'), [['review', 'done']], 'only the made review is handed out');
      }
      assert.ok(!stepRows(e).some((s) => s.outcome === 'superseded'));
      const reviews = await liveReviews(e, work.id);
      assert.strictEqual(reviews.length, before ? 2 : 3);
      assert.deepStrictEqual([...new Set(reviews.map((r) => holderOf(e, r.id)))].sort(), ['rv1', 'rv2']);
      await holdAll(e, work.id, tree);
      assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
      assert.strictEqual(await merged(e, work.id), true);
    } finally { await e.close(); }
  }
});

test('a made review that spawns the worker a spawning entry names makes one reviewer, not two; one that names no worker_id is a reviewer of its own, and the figures say so', async () => {
  const e = await env('made-spawn');
  try {
    const plan = { review: [{ spawn: { ...SPAWN, worker_id: 'rvS' } }, { worker: 'rv2' }], ...REST };
    const a = await workDone(e, plan, { builder: 'builder-a', label: 'a' });
    await e.worker('rv2', a.tree);
    const named = await made(e, [a.work.id], { spawn: { ...SPAWN, worker_id: 'rvS' } }, { id: 'r-named' });
    assert.strictEqual(named.agents.reviewers, 1, 'the made review spawns one reviewer');
    assert.strictEqual(named.agents.pending_spawns, undefined, 'and the spawning entry it serves spawns none of its own');
    const { x, spawned } = rig(e);
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'review'), [['review', 'done'], ['review', 'done']]);
    assert.deepStrictEqual(spawned, ['rvS'], 'one spawn');
    assert.deepStrictEqual((await liveReviews(e, a.work.id)).map((r) => holderOf(e, r.id)).sort(), ['rv2', 'rvS']);
    // A made review whose spawn has no worker_id is another reviewer: the entry still spawns its own.
    const b = await workDone(e, plan, { builder: 'builder-b', label: 'b' });
    const anon = await made(e, [b.work.id], { spawn: SPAWN }, { id: 'r-anon' });
    assert.strictEqual(anon.agents.reviewers, 1);
    assert.deepStrictEqual(anon.agents.pending_spawns, { builders: 0, reviewers: 1 }, 'the entry spawns its own reviewer besides');
  } finally { await e.close(); }
});

test('a made review over two works that each have a list plan counts per work: its reviewer serves the entry it is listed for on each, and is an extra review on each where it is not', async () => {
  // A worker holds one review at a time, so the works list different partners: rv1 is listed on both in the first case, on neither in the second.
  for (const [reviewer, planA, planB] of [['rv1', ['rv1', 'rv2'], ['rv3', 'rv1']], ['rv9', ['rv1', 'rv2'], ['rv3', 'rv4']]]) {
    const e = await env(`made-multi-${reviewer}`);
    try {
      const listed = (ws) => ({ review: ws.map((worker) => ({ worker })), ...REST });
      const a = await workDone(e, listed(planA), { builder: 'builder-a', label: 'a' });
      const b = await workDone(e, listed(planB), { builder: 'builder-b', label: 'b' });
      for (const w of ['rv1', 'rv2', 'rv3', 'rv4', 'rv9']) await e.worker(w, a.tree);
      const R = await made(e, [a.work.id, b.work.id], { worker: reviewer });
      const { x } = rig(e);
      await x.tick();
      const per = reviewer === 'rv1' ? 2 : 3; // the made review stands for a listed entry on each work, or is an extra one on each
      for (const w of [a.work, b.work]) assert.strictEqual((await liveReviews(e, w.id)).length, per, `${w.id} has ${per} reviews`);
      // The made review judges each work. The plans' own reviews hold; the made review holds A and refutes B.
      for (const r of (await tasksNow(e)).filter((t) => t.acceptance && t.acceptance.verdict === true && t.id !== R.id && t.state !== 'cancelled')) await judge(e, r.id, holderOf(e, r.id), a.tree);
      await judge(e, R.id, reviewer, a.tree, { summary: 'mixed', verdicts: { [a.work.id]: HOLDS, [b.work.id]: { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] } } });
      const now = await tasksNow(e);
      assert.deepStrictEqual([a.work.id, b.work.id].map((id) => now.find((t) => t.id === id).review.state), ['holds', 'refuted'], 'a verdict for each work');
      assert.strictEqual((await mergeBlock(e, b.work.id)) !== null, true, 'B is not held');
      assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'integrate'), [['integrate', 'done']], 'A merges on all its reviews');
    } finally { await e.close(); }
  }
});

test('a made review is a review of a work whose plan lists reviewers: task_create says how many reviews the work needs, naming the made one when it is a listed reviewer\'s', async () => {
  const e = await env('made-notice');
  try {
    const { work } = await workDone(e, LIST);
    const own = await made(e, [work.id], { worker: 'rv1' });
    assert.match(own.review_notice, /lists 2 reviewers \(rv1, rv2\): this review fills rv1's entry, so the work needs 2 reviews to hold$/);
    const other = await made(e, [work.id], { worker: 'rv3' });
    assert.match(other.review_notice, /the work needs 3 reviews to hold/, 'the made review that names a listed reviewer is already counted as that entry\'s');
  } finally { await e.close(); }
});
