'use strict';
require('../helpers/tmp.cjs');
// policy-review-neighbours-one-work.test.cjs - a run with ONE work gets no neighbours section on any review of it: the work, a fix's re-review, a follow-up
// and a follow-up's fix. The work, its fixes, its follow-ups and their fixes are one work (run/review-neighbours.cjs rootOf), through the real core and
// the real plan executor, with the whole chain walked: refuted, fixed, re-reviewed, merged, followed up, reviewed, refuted, fixed, re-reviewed.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const PLAN = { ...M.PLAN, review: { worker: 'rv' }, follow_up: 'plan' };
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const rowId = (out) => out.steps[0].row_ref.replace('task:', '');

async function hand(e, taskId, result, tree) {
  const l = M.leaseOf(e, taskId);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: taskId, worktree: tree, trigger: 'release' });
}
const specOf = async (e, id) => (await M.rowOf(e, id)).spec;

test('a one-work run: no review of the work, its fix, its follow-up or the follow-up\'s fix names a neighbour', async () => {
  const e = await M.env({ label: 'neighbours-one-work' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const t = await e.orch.task.create({ id: 'only', spec: 'the only work of this run', acceptance: M.PASS, policy: PLAN, files_owned: ['a.txt'] });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
    const reviews = [];
    const review = async () => { const o = await e.tick(); assert.deepStrictEqual(names(o), [['review', 'done']]); reviews.push(rowId(o)); return rowId(o); };
    const reReview = async () => { const o = await e.tick(); assert.deepStrictEqual(names(o), [['re_review', 'done']]); reviews.push(rowId(o)); return rowId(o); };
    const fix = async (tag) => { const o = await e.tick(); assert.deepStrictEqual(names(o), [['fix', 'done']]); const id = rowId(o); write(wt, `${tag}.txt`, 'x\n'); commit(wt, `fix ${id}`); assert.strictEqual((await hand(e, id, { branch: 'b', head: tag }, wt)).state, 'done'); return id; };
    const block = [{ severity: 'blocking', clause: 'a', note: 'a finding' }];
    await hand(e, await review(), { verdict: 'refuted', summary: 'no', findings: block }, wt);
    await fix('f1');
    await hand(e, await reReview(), { verdict: 'holds', summary: 'fixed', findings: [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }] }, wt);
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'done']]);
    assert.deepStrictEqual(names(await e.tick()), [['follow_up', 'done']]);
    const fu = e.raw('SELECT id FROM task WHERE follows_up IS NOT NULL ORDER BY seq DESC LIMIT 1')[0].id;
    write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up work');
    assert.strictEqual((await hand(e, fu, { branch: 'b', head: 'f' }, wt)).state, 'done');
    await hand(e, await review(), { verdict: 'refuted', summary: 'no', findings: block }, wt);
    await fix('f2');
    await reReview();
    assert.strictEqual(reviews.length, 4, 'the work\'s review and re-review, the follow-up\'s review and re-review');
    for (const id of reviews) {
      const s = await specOf(e, id);
      assert.ok(!s.includes('Neighbouring tasks') && !s.includes('beside this one'), `${id}: ${s}`);
      assert.ok(!/\n- \S+ \(/.test(s), `${id} lists no neighbour: ${s}`);
    }
    const fuReview = await specOf(e, reviews[2]);
    assert.ok(fuReview.startsWith(`Review ${fu}: judge whether its work meets its acceptance.`), 'the follow-up\'s review is the one the executor made');
  } finally { await e.close(); }
});
