'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-followup.test.cjs — a plan of three reviewers whose should-fix follow-up carries the findings of two of them: the follow-up is re-checked by those two, and the
// floor asks as many as the follow-up has review steps (review-panel.cjs shape), so it merges on their two holds instead of stalling on `reviews_short` for ever. The REAL core and executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { guarded, git, write, commit } = require('../core/worktree-helpers.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { env, workDone, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const holdsWith = (note) => ({ verdict: 'holds', summary: 'fine', findings: note ? [{ severity: 'should-fix', clause: 'a', note }] : [] });
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const holderOf = (e, id) => { const r = e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0]; return r ? r.holder : null; };
const liveReviews = async (e, id) => (await tasksNow(e)).filter((t) => t.state !== 'cancelled' && t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(id));
async function judge(e, review, rv, tree, result) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, rv, `${review} is held by ${rv}`);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
async function holdAll(e, id, tree, res) { for (const r of await liveReviews(e, id)) { const h = holderOf(e, r.id); if (h && r.state !== 'done' && !r.results) await judge(e, r.id, h, tree, res(h)); } }

test('a follow-up raised by two of three listed reviewers merges once those two hold it', async () => {
  const e = await env('fu-two-of-three', { max_follow_ups: 1 });
  try {
    const plan = { review: [{ worker: 'rv1' }, { worker: 'rv2' }, { worker: 'rv3' }], ...REST, follow_up: 'plan' };
    const { work, tree } = await workDone(e, plan);
    const common = git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: path.dirname(common).split('\\').join('/') });
    for (const w of ['rv1', 'rv2', 'rv3']) await e.worker(w, tree);
    const spawnFor = (stepCore) => async (a) => { await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    const x = e.exec({ spawnFor, stopWorker: async () => {} });
    assert.deepStrictEqual(names(await x.tick()), [['review', 'done'], ['review', 'done'], ['review', 'done']]);
    await holdAll(e, work.id, tree, (h) => (h === 'rv3' ? holdsWith() : holdsWith(`${h}-should`)));
    let fu = null;
    for (let i = 0; i < 5 && !fu; i++) { await x.tick(); fu = (await tasksNow(e)).find((t) => t.follows_up); }
    assert.ok(fu, 'one follow-up is made for the two reviewers\' findings');
    const b = await e.worker('builder-1', tree);
    write(tree, 'fu.txt', 'fu\n'); commit(tree, 'follow-up');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fu.id)[0];
    await b.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h3' } });
    await e.h.task.evaluate({ task_id: fu.id, worktree: tree, trigger: 'release' });
    await x.tick();
    const raisers = (await liveReviews(e, fu.id)).map((r) => holderOf(e, r.id)).sort();
    assert.deepStrictEqual(raisers, ['rv1', 'rv2'], 'only the two who raised findings re-check it');
    const state = async () => { const all = await tasksNow(e); return BG.mergeBlock(all.find((t) => t.id === fu.id), { byId: new Map(all.map((t) => [t.id, t])), runId: RUN }); };
    await judge(e, (await liveReviews(e, fu.id)).find((r) => holderOf(e, r.id) === 'rv1').id, 'rv1', tree, holdsWith());
    assert.strictEqual((await state() || {}).code, 'review_not_holding', 'one of two has answered: not held');
    await holdAll(e, fu.id, tree, () => holdsWith());
    assert.notStrictEqual((await state() || {}).code, 'reviews_short', 'two holds are all the follow-up\'s review steps ask for');
  } finally { await e.close(); }
});
