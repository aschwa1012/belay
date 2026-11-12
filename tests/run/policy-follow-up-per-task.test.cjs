'use strict';
require('../helpers/tmp.cjs');
// policy-follow-up-per-task.test.cjs — a review over two tasks that handed back a verdict for each: the task held with a should-fix finding of its own gets
// its follow-up once it has merged, in ITS tree, from ITS builder, re-checked by the reviewer; the other task is untouched. The REAL core and git.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const fwd = (p) => String(p).split('\\').join('/');
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);

test('a review with a verdict for each task: only the task with a should-fix finding of its own gets a follow-up, from its builder, in its tree', async () => {
  const e = await M.env({ label: 'fu-per-task' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const plan = { ...M.PLAN, follow_up: 'plan' };
    const work = async (label, builder) => {
      const t = await e.orch.task.create({ spec: `write ${label}.txt`, acceptance: M.PASS, policy: plan });
      const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
      write(wt, `${label}.txt`, `${label}\n`); commit(wt, `task ${t.id}`);
      assert.strictEqual((await M.handBack(e, builder, t, undefined, wt)).state, 'done');
      return { t, wt };
    };
    const A = await work('a', 'builder-a'), B = await work('b', 'builder-b');
    const review = await e.orch.task.create({ spec: 'review both', depends_on: [A.t.id, B.t.id], acceptance: { verdict: true } });
    await M.handBack(e, 'rv', review, { summary: 'both hold', verdicts: {
      [A.t.id]: { verdict: 'holds', findings: [] },
      [B.t.id]: { verdict: 'holds', findings: [{ severity: 'should-fix', clause: 'a', note: 'b.txt is slow' }] },
    } });
    const out1 = await e.tick();
    assert.deepStrictEqual(names(out1).filter((s) => s[0] === 'integrate').map((s) => s[2]), ['done', 'done'], JSON.stringify(M.stepsOf(e)));
    assert.ok(!out1.steps.some((s) => s.step === 'follow_up'), 'a follow-up follows a merged work');
    const out2 = await e.tick();
    const fus = out2.steps.filter((s) => s.step === 'follow_up');
    assert.deepStrictEqual(fus.map((s) => [s.task_id, s.outcome]), [[B.t.id, 'done']], JSON.stringify(M.stepsOf(e)));
    const fuId = e.raw("SELECT row_ref FROM policy_step WHERE step = 'follow_up' ORDER BY seq DESC LIMIT 1")[0].row_ref.replace('task:', '');
    const F = await M.rowOf(e, fuId);
    assert.strictEqual(F.follows_up.task_id, B.t.id);
    assert.strictEqual(fwd(F.worktree.path), fwd(B.wt), 'in B\'s own tree');
    assert.strictEqual(M.leaseOf(e, fuId).holder, 'builder-b', 'B\'s own builder');
    assert.deepStrictEqual(e.raw('SELECT DISTINCT id FROM task WHERE follows_up IS NOT NULL').map((r) => r.id), [fuId], 'A has no follow-up');
    // the builder does it; the reviewer that raised the findings re-checks it
    write(B.wt, 'f.txt', 'f\n'); commit(B.wt, 'follow-up work');
    await (await e.worker('builder-b')).lease.release({ lease_id: M.leaseOf(e, fuId).id, reason: 'done', result: { branch: 'b', head: 'f' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: fuId, worktree: B.wt, trigger: 'release' })).state, 'done');
    assert.ok((await e.tick()).steps.some((s) => s.step === 'review' && s.outcome === 'done'), JSON.stringify(M.stepsOf(e)));
    const rv = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fuId));
    assert.strictEqual(M.leaseOf(e, rv.id).holder, 'rv');
    assert.strictEqual((await M.rowOf(e, A.t.id)).state, 'done');
  } finally { await e.close(); }
});

test('one task refuted with 50 blocking findings (the flattened list is cut there), the other held with a should-fix of its own: it still gets its follow-up, quoting only its finding', async () => {
  const e = await M.env({ label: 'fu-per-task-cap' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const plan = { ...M.PLAN, follow_up: 'plan' };
    const work = async (label, builder) => {
      const t = await e.orch.task.create({ spec: `write ${label}.txt`, acceptance: M.PASS, files_owned: [`${label}.txt`, 'f.txt'], policy: plan });
      const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
      write(wt, `${label}.txt`, `${label}\n`); commit(wt, `task ${t.id}`);
      assert.strictEqual((await M.handBack(e, builder, t, undefined, wt)).state, 'done');
      return { t, wt };
    };
    const A = await work('a', 'builder-a'), B = await work('b', 'builder-b');
    const blocking = Array.from({ length: 50 }, (_, i) => ({ severity: 'blocking', clause: 'a', note: `p${i}` }));
    const review = await e.orch.task.create({ spec: 'review both', depends_on: [A.t.id, B.t.id], acceptance: { verdict: true } });
    await M.handBack(e, 'rv', review, { summary: 'A refuted, B holds', verdicts: {
      [A.t.id]: { verdict: 'refuted', findings: blocking },
      [B.t.id]: { verdict: 'holds', findings: [{ severity: 'should-fix', clause: 'a', note: 'b.txt is slow', file: 'b.txt' }] },
    } });
    await e.tick(); // B merges
    assert.strictEqual((await M.rowOf(e, B.t.id)).integration.state, 'merged');
    await e.tick();
    const fu = e.raw("SELECT row_ref FROM policy_step WHERE step = 'follow_up' AND outcome = 'done' ORDER BY seq")[0];
    assert.ok(fu, 'B gets its follow-up: ' + JSON.stringify(M.stepsOf(e)));
    const F = await M.rowOf(e, fu.row_ref.slice(5));
    assert.strictEqual(F.follows_up.task_id, B.t.id);
    assert.strictEqual(fwd(F.worktree.path), fwd(B.wt), 'in B\'s tree');
    assert.strictEqual(M.leaseOf(e, F.id).holder, 'builder-b');
    assert.match(F.spec, /b\.txt is slow/);
    assert.ok(!/p\d/.test(F.spec), 'A\'s blocking findings are not quoted');
    assert.deepStrictEqual(e.raw('SELECT DISTINCT id FROM task WHERE follows_up IS NOT NULL').map((r) => r.id), [F.id]);
  } finally { await e.close(); }
});
