'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-fixes.test.cjs — the review round's fixes to the plan's review list, each on the REAL core and executor: the review_notice states the number the work will need in every order a made
// review is created in (before the steps ran, naming a listed worker or not); a made review handed BY HAND to another worker stands for its named worker's entry only until someone holds it
// (afterwards that entry is made by its own step, so the run ends with every entry reviewed); and a plan whose review is ONE object re-checks a follow-up as it did before lists existed.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { guarded, git, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const HOLDS = (note) => ({ verdict: 'holds', summary: 'fine', findings: note ? [{ severity: 'should-fix', clause: 'a', note }] : [] });
const LIST = { review: [{ worker: 'rv1' }, { worker: 'rv2' }], ...REST };
const holderOf = (e, id) => { const r = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return r ? r.holder : null; };
const liveReviews = async (e, id) => (await tasksNow(e)).filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(id));
const state = async (e, id) => (await tasksNow(e)).find((t) => t.id === id);
const made = (e, deps, review, extra = {}) => e.orch.task.create({ spec: `review ${deps.join(' and ')}`, depends_on: deps, acceptance: { verdict: true }, policy: { review }, ...extra });
async function judge(e, review, rv, tree, result) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
async function holdAll(e, id, tree, res = () => HOLDS()) { for (const r of await liveReviews(e, id)) { const h = holderOf(e, r.id); if (h && r.state !== 'done' && !r.results) await judge(e, r.id, h, tree, res(h)); } }
function rig(e) {
  const spawnFor = (stepCore) => async (a) => { await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
  return e.exec({ spawnFor, stopWorker: async () => {} });
}
const doneWake = async (e) => { const tasks = await tasksNow(e); const { doneOf } = require('../../src/run/done-wake.cjs'); return doneOf({ runId: RUN, tasks, integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] }); };
const wakes = async (e) => PW.derive({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });

test('review_notice: a made review naming a listed worker, created before the steps ran, fills that entry and the work needs two; one naming an unlisted worker is an additional third', async () => {
  const e = await env('fix-notice-made');
  try {
    const { work: w, tree } = await workDone(e, LIST);
    for (const n of ['rv1', 'rv2', 'rv3']) await e.worker(n, tree);
    const own = await made(e, [w.id], { worker: 'rv1' });
    assert.match(own.review_notice, /lists 2 reviewers \(rv1, rv2\): this review fills rv1's entry, so the work needs 2 reviews to hold$/, 'it is rv1\'s review, so the steps make only rv2\'s');
    const other = await made(e, [w.id], { worker: 'rv3' });
    assert.match(other.review_notice, /this review is an additional one, so the work needs 3 reviews to hold \(2 if you assign it to rv2, whose entry it then fills\)$/, 'rv1\'s entry is filled: only rv2\'s is open');
    await rig(e).tick();
    assert.strictEqual((await liveReviews(e, w.id)).length, 3, 'the notice said three: made rv1, made rv3 and the step\'s rv2');
    assert.deepStrictEqual((await liveReviews(e, w.id)).map((r) => holderOf(e, r.id)).sort(), ['rv1', 'rv2', 'rv3'], 'one review by each: rv2 by the step, rv1 and rv3 the made ones');
  } finally { await e.close(); }
});

test('review_notice: once the entries are served no review assigned to a listed reviewer fills anything, so the notice has no such clause and the count is the true one', async () => {
  const e = await env('fix-notice-served');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const n of ['rv1', 'rv2']) await e.worker(n, tree);
    await rig(e).tick();
    const hand = await e.orch.task.create({ spec: 'mine', depends_on: [work.id], acceptance: { verdict: true } });
    assert.match(hand.review_notice, /so the work needs 3 reviews to hold$/);
    assert.doesNotMatch(hand.review_notice, /if you assign/);
  } finally { await e.close(); }
});

for (const [to, why] of [['rv3', 'an unlisted worker: an extra review'], ['rv2', 'the other listed worker: it fills rv2\'s own entry']]) {
  test(`a made review naming rv1 and handed BY HAND to ${to} (${why}): rv1's entry is made by its own step, and the run ends with every entry reviewed`, async () => {
    const e = await env(`fix-handed-${to}`);
    try {
      const { work, tree } = await workDone(e, LIST);
      for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
      const m = await made(e, [work.id], { worker: 'rv1' });
      await e.orch.task.assign({ task_id: m.id, worker_id: to });
      const x = rig(e);
      await x.tick();
      const holders = (await liveReviews(e, work.id)).map((r) => holderOf(e, r.id)).sort();
      assert.ok(holders.includes('rv1') && holders.includes('rv2'), `rv1 and rv2 each review it: ${holders}`);
      assert.strictEqual(holders.filter((h) => h === 'rv1').length, 1, 'one review by rv1, made by its own step');
      assert.strictEqual(holders.length, to === 'rv3' ? 3 : 2, 'the review handed to rv2 serves rv2\'s entry, so only rv1\'s is made; one handed to rv3 is an extra');
      await holdAll(e, work.id, tree);
      await x.tick();
      assert.strictEqual(((await state(e, work.id)).integration || {}).state, 'merged', 'every entry reviewed and every review holding: it merges');
      assert.ok(await doneWake(e), 'and the run is done');
      assert.deepStrictEqual((await wakes(e)).filter((d) => d.exception), [], 'no stalled step');
    } finally { await e.close(); }
  });
}

test('a made review naming rv1 that nobody holds yet still stands for rv1\'s entry: belay hands it out and makes no second review by rv1', async () => {
  const e = await env('fix-unheld');
  try {
    const { work, tree } = await workDone(e, LIST);
    for (const w of ['rv1', 'rv2']) await e.worker(w, tree);
    await made(e, [work.id], { worker: 'rv1' });
    await rig(e).tick();
    const hs = (await liveReviews(e, work.id)).map((r) => holderOf(e, r.id)).sort();
    assert.deepStrictEqual(hs, ['rv1', 'rv2'], 'two reviews in all, one by each');
  } finally { await e.close(); }
});

test('a plan whose review is ONE object re-checks a follow-up exactly as before: the deciding raiser alone, one review, held on the follow-up\'s own row, merged on that one hold', async () => {
  const e = await env('fix-single-follow-up', { max_follow_ups: 1 });
  try {
    const { work, tree } = await workDone(e, { review: { worker: 'rv1' }, ...REST, follow_up: 'plan' });
    const common = git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: path.dirname(common).split('\\').join('/') });
    for (const w of ['rv1', 'rv3']) await e.worker(w, tree);
    const x = rig(e);
    await x.tick();
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv3' });
    await holdAll(e, work.id, tree, (h) => HOLDS(`${h}-should`));
    let fu = null;
    for (let i = 0; i < 5 && !fu; i++) { await x.tick(); fu = (await tasksNow(e)).find((t) => t.follows_up); }
    assert.ok(fu, 'a follow-up carries both reviewers\' findings');
    assert.ok(fu.follows_up.review_ids && fu.follows_up.review_ids.length >= 1, 'two reviews raised it');
    const b = await e.worker('builder-1', tree);
    write(tree, 'fu.txt', 'fu\n'); commit(tree, 'follow-up');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fu.id)[0];
    await b.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h3' } });
    await e.h.task.evaluate({ task_id: fu.id, worktree: tree, trigger: 'release' });
    await x.tick();
    const rs = await liveReviews(e, fu.id);
    assert.strictEqual(rs.length, 1, 'one review re-checks it, as on the line');
    const steps = (await e.h.policy.list({})).rows.filter((s) => s.step === 'review' && s.task_id === fu.id);
    assert.deepStrictEqual(steps.map((s) => [s.trigger_table, s.trigger_id]), [['task', fu.id]], 'keyed on the follow-up\'s own row, not on a run key');
    await judge(e, rs[0].id, holderOf(e, rs[0].id), tree, HOLDS());
    await x.tick();
    assert.strictEqual(((await state(e, fu.id)).integration || {}).state, 'merged', 'it merges on that one hold');
  } finally { await e.close(); }
});
