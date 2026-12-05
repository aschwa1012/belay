'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// merge-review-state.test.cjs: a merge made by hand of work with no review, an unanswered review, a refuted review, a held one, or a
// same-tree follow-up with no review of its own is accepted as it always was, and each entry of the integration row's merged[] records the
// review state the task was in as the merge began. A review answered afterwards does not change the record; a row without the field is
// read as before.

const { test } = require('node:test');
const assert = require('node:assert');
const M = require('./policy-matrix-env.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');

// A done task in its own tree. -> the task row.
async function built(e, repo, label, policy) {
  const t = await e.orch.task.create({ spec: `${label} work`, acceptance: M.PASS, ...(policy !== undefined ? { policy } : {}) });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${label}.txt`, `${label}\n`); commit(wt, `task ${t.id}`);
  const row = await M.handBack(e, `b-${label}`, t, undefined, wt);
  assert.strictEqual(row.state, 'done', `${label} is done`);
  return t;
}
const recordOf = async (e, integrationId, taskId) => {
  const r = (await e.op.integration.list({})).integrations.find((x) => x.id === integrationId);
  const m = r.merged.find((x) => x.task_id === taskId);
  return { row: r, entry: m };
};

// The five cases of the review of unreviewed merges. Each: how the task is made, and the state a merge must record.
const CASES = [
  ['done, no plan, no review', async (e, repo) => ({ t: await built(e, repo, 'np', null), want: { state: null, review_id: null } })],
  ['the plan asks for a review that was never made', async (e, repo) => ({ t: await built(e, repo, 'pr', { review: { worker: 'rvP' }, integrate: 'on_hold' }), want: { state: null, review_id: null } })],
  ['a review made and not answered', async (e, repo) => {
    const t = await built(e, repo, 'up', null);
    const review = await e.orch.task.create({ spec: 'up review', depends_on: [t.id], acceptance: { verdict: true } });
    return { t, want: { state: 'pending', review_id: review.id } };
  }],
  ['a refuted review', async (e, repo) => {
    const t = await built(e, repo, 'rf', null);
    const { review } = await M.reviewed(e, t, 'rf', 'refuted', { judge: 'rvR' });
    return { t, want: { state: 'refuted', review_id: review.id } };
  }],
  ['a review that holds', async (e, repo) => {
    const t = await built(e, repo, 'hd', null);
    const { review } = await M.reviewed(e, t, 'hd', 'holds', { judge: 'rvH' });
    return { t, want: { state: 'holds', review_id: review.id } };
  }],
];

for (const [name, make] of CASES) {
  for (const caller of ['orchestrator', 'operator']) {
    test(`${name}: the ${caller}'s merge is accepted and records the review state as it was, and a later review answer does not change it`, async () => {
      const e = await M.env({ label: `mrs-${caller}` });
      try {
        const repo = makeRepo(e.dir);
        await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
        const { t, want } = await make(e, repo);
        const merged = await (caller === 'orchestrator' ? e.orch : e.op).integration.merge({ task_ids: [t.id] });
        assert.ok(['evaluated', 'merged'].includes(merged.state), `accepted: ${merged.state}`);
        const entry = merged.merged.find((x) => x.task_id === t.id);
        assert.deepStrictEqual({ state: entry.review_at_merge.state, review_id: entry.review_at_merge.review_id }, want);
        // a review answered after the merge: the task view moves, the record does not
        await M.reviewed(e, t, `late-${caller}`, 'holds', { judge: `late-${caller}` });
        const after = await recordOf(e, merged.id, t.id);
        assert.deepStrictEqual({ state: after.entry.review_at_merge.state, review_id: after.entry.review_at_merge.review_id }, want, 'unchanged by a later review');
        // the same work named again: an entry for work already on the branch is not a landing and carries no record of its own
        const again = await (caller === 'orchestrator' ? e.orch : e.op).integration.merge({ task_ids: [t.id] });
        for (const x of (again.merged || []).filter((m) => m.task_id === t.id && (m.already || m.by_this_call === false))) assert.strictEqual(x.review_at_merge, undefined, 'work already landed gets no new record');
        const first = await recordOf(e, merged.id, t.id);
        assert.deepStrictEqual({ state: first.entry.review_at_merge.state, review_id: first.entry.review_at_merge.review_id }, want, 'the landing row keeps its record');
      } finally { await e.close(); }
    });
  }
}

test('a same-tree follow-up handed in with no review of its own: the merge is accepted and records no review, and a later review answer does not change it', async () => {
  const F = require('./follow-up-tree-env.cjs');
  const e = await M.env({ label: 'mrs-follow-up' });
  try {
    const { wt } = await F.held(e, { label: 'fw' });
    await e.tick(); await e.tick();
    const [fu] = await F.followUps(e);
    assert.ok(fu, 'the plan made the follow-up');
    await F.handIn(e, fu.id, wt, 'fu.txt');
    const merged = await e.orch.integration.merge({ task_ids: [fu.id] });
    const entry = merged.merged.find((x) => x.task_id === fu.id);
    assert.deepStrictEqual({ state: entry.review_at_merge.state, review_id: entry.review_at_merge.review_id }, { state: null, review_id: null });
    await M.reviewed(e, fu, 'late-fu', 'holds', { judge: 'late-fu' });
    const after = (await e.op.integration.list({})).integrations.find((x) => x.id === merged.id).merged.find((x) => x.task_id === fu.id);
    assert.deepStrictEqual({ state: after.review_at_merge.state, review_id: after.review_at_merge.review_id }, { state: null, review_id: null });
  } finally { await e.close(); }
});

test('work refuted and merged by hand, then fixed, re-reviewed to hold and merged by the plan: the closing report says it first merged while refuted, and is as before without the record', async () => {
  const DRD = require('../../src/run/done-read.cjs');
  const e = await M.env({ label: 'mrs-fixed' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const t = await e.orch.task.create({ spec: 'W work', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'W.txt', 'W\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'b-W', t, undefined, wt)).state, 'done');
    const first = await M.reviewed(e, t, 'w1', 'refuted', { judge: 'rvP' });
    const landed = await e.orch.integration.merge({ task_ids: [t.id] });
    assert.deepStrictEqual({ state: landed.merged[0].review_at_merge.state, review_id: landed.merged[0].review_at_merge.review_id }, { state: 'refuted', review_id: first.review.id });
    await e.tick();
    const fix = M.fixesOf(e, t.id)[0].id;
    write(wt, 'W.txt', 'W, fixed\n'); commit(wt, `fix ${fix}`);
    const l = M.leaseOf(e, fix);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: fix, worktree: wt, trigger: 'release' })).state, 'done');
    await e.tick();
    const rr = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fix) && M.leaseOf(e, r.id)).id;
    const rl = M.leaseOf(e, rr);
    await (await e.worker(rl.holder)).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    await e.h.task.evaluate({ task_id: rr, worktree: wt, trigger: 'release' });
    for (let i = 0; i < 4; i += 1) await e.tick();
    const all = await M.rowsOf(e);
    assert.strictEqual(all.find((r) => r.id === t.id).review.state, 'holds', 'the work holds now');
    const integrations = (await e.op.integration.list({})).integrations;
    const answer = { run: { id: M.RUN }, workers: [{ run_id: M.RUN, cost_usd: 0 }], last_done: {} };
    const lineOf = (ints) => DRD.derive({ all, integrations: ints, steps: [] }, answer).works.find((w) => w.id === t.id);
    const stripped = integrations.map((r) => ({ ...r, merged: (r.merged || []).map(({ review_at_merge, ...m }) => m) }));
    assert.doesNotMatch(lineOf(stripped).reviews, /merged while/);
    assert.match(lineOf(integrations).reviews, new RegExp(`merged while refuted by ${first.review.id}$`));
  } finally { await e.close(); }
});

test('a merged[] entry written before the field has none, and nothing reads it as a record', async () => {
  const MRS = require('../../src/core/merge-review-state.cjs');
  const old = { task_id: 'T', sha: 'abc', by_this_call: true };
  assert.deepStrictEqual(MRS.withReview(old, undefined), old, 'no record, no field');
  assert.deepStrictEqual(MRS.withReview(old, { state: null, review_id: null }).review_at_merge, { state: null, review_id: null });
  const failing = MRS.reader({ store: null });
  assert.strictEqual(failing('T'), undefined, 'a read that fails records nothing and merges as before');
});
