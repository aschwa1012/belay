'use strict';
require('../helpers/tmp.cjs');
// done-report-cases.test.cjs — two lines of the closing report that only the real plan executor can produce: a work whose follow-up merged, and a review over two
// works that handed back a verdict for each (one refuted and fixed, one held). The rows are the executor's own; the report is read as `status { done_full: true }` reads it.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const DRD = require('../../src/run/done-read.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const PLAN = { ...M.PLAN, follow_up: 'plan' };
const dones = (ws) => ws.filter((w) => w.event === 'policy_done');
const isReview = (r) => r.acceptance && r.acceptance.verdict === true;

async function built(e, repo, name, builder) {
  const t = await e.orch.task.create({ spec: `write ${name}.txt`, acceptance: M.PASS, policy: PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${name}.txt`, `${name}\n`); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, builder, t, undefined, wt)).state, 'done');
  return { t, wt };
}
async function release(e, taskId, result, tree) {
  const l = M.leaseOf(e, taskId);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: taskId, worktree: tree, trigger: 'release' });
}
// The review the plan made over `taskId` (its lease is held by the reviewer it named).
const reviewOf = async (e, taskId) => (await M.rowsOf(e)).find((r) => isReview(r) && r.depends_on.includes(taskId) && M.leaseOf(e, r.id) && r.state !== 'done' && r.state !== 'released');
async function untilDone(e) { for (let i = 0; i < 10 && !dones(e.wakes).length; i += 1) { await e.tick(); await e.poll(); } assert.strictEqual(dones(e.wakes).length, 1, 'done, once'); }
async function readReport(e) {
  const status = await e.orch.status.get({ run_id: M.RUN, done_full: true });
  assert.strictEqual(status.last_done.current, true);
  const call = (m, args) => { const [ns, fn] = m.split('.'); return e.orch[ns][fn](args); };
  return (await DRD.closingAnswer(status, call, { done_full: true })).closing_report;
}

test('a work whose follow-up merged reads "merged, follow-up merged", with the review of each', async () => {
  const e = await M.env({ label: 'closing-follow-up' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const A = await built(e, repo, 'a', 'builder-a');
    await M.reviewed(e, A.t, 'a', 'holds', { findings: [{ severity: 'should-fix', clause: 'a', note: 'a.txt is slow' }], judge: 'rv' });
    await e.tick(); // A merges
    const out = await e.tick();
    const fu = out.steps.find((s) => s.step === 'follow_up');
    assert.ok(fu && fu.outcome === 'done', JSON.stringify(M.stepsOf(e)));
    const fuId = e.raw("SELECT row_ref FROM policy_step WHERE step = 'follow_up' ORDER BY seq DESC LIMIT 1")[0].row_ref.replace('task:', '');
    write(A.wt, 'f.txt', 'f\n'); commit(A.wt, 'follow-up work');
    assert.strictEqual((await release(e, fuId, { branch: 'b', head: 'f' }, A.wt)).state, 'done');
    assert.ok((await e.tick()).steps.some((s) => s.step === 'review' && s.outcome === 'done'), JSON.stringify(M.stepsOf(e)));
    await release(e, (await reviewOf(e, fuId)).id, { verdict: 'holds', summary: 'ok', findings: [] }, A.wt);
    await untilDone(e);
    const R = await readReport(e);
    assert.strictEqual(R.works_total, 1);
    assert.deepStrictEqual(R.works, [{ id: A.t.id, ended: 'merged, follow-up merged', reviews: 'held by rv, held by rv' }]);
    assert.strictEqual(R.open_findings.count, 0, 'the follow-up answered the finding');
  } finally { await e.close(); }
});

test('a review over two works with a verdict for each: the report gives each work its own verdict, not the review\'s overall one', async () => {
  const e = await M.env({ label: 'closing-two-works' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 0 });
    await e.worker('rv');
    const A = await built(e, repo, 'a', 'builder-a'), B = await built(e, repo, 'b', 'builder-b');
    const review = await e.orch.task.create({ spec: 'review both', depends_on: [A.t.id, B.t.id], acceptance: { verdict: true } });
    await M.handBack(e, 'rv', review, { summary: 'A refuted, B holds', verdicts: {
      [A.t.id]: { verdict: 'refuted', findings: [{ severity: 'blocking', clause: 'a', note: 'a.txt is wrong' }] },
      [B.t.id]: { verdict: 'holds', findings: [] },
    } });
    await e.tick();
    const fixes = M.fixesOf(e, A.t.id);
    assert.strictEqual(fixes.length, 1, JSON.stringify(M.stepsOf(e)));
    write(A.wt, 'a.txt', 'a, fixed\n'); commit(A.wt, `fix ${fixes[0].id}`);
    assert.strictEqual((await release(e, fixes[0].id, { branch: 'b', head: 'h2' }, A.wt)).state, 'done');
    await e.tick();
    const again = (await M.rowsOf(e)).find((r) => isReview(r) && r.depends_on.includes(fixes[0].id) && M.leaseOf(e, r.id));
    await release(e, again.id, { verdict: 'holds', summary: 'fixed', findings: [] }, A.wt);
    await untilDone(e);
    const R = await readReport(e);
    const by = Object.fromEntries(R.works.map((w) => [w.id, w]));
    assert.strictEqual(by[A.t.id].ended, 'merged after 1 fix round');
    assert.strictEqual(by[A.t.id].reviews, 'refuted by rv, held by rv');
    assert.deepStrictEqual(by[B.t.id], { id: B.t.id, ended: 'merged', reviews: 'held by rv' }, 'B was held by the two-work review although A was refuted');
    assert.deepStrictEqual(R.works.map((w) => w.id), [A.t.id, B.t.id], 'the fixed work first');
  } finally { await e.close(); }
});
