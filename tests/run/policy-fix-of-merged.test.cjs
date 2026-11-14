'use strict';
require('../helpers/tmp.cjs');
// A work the plan already merged is refuted by a later judgement; its fix is done and held by a review. The work is on the branch without the fix, so the
// plan must merge work plus fix (retrying the merge, re-running the merged head's checks) before the run is done, and the done record must not say the fix
// landed when it did not. Two paths: a review over several tasks judged again, and a second review of one task. REAL core, REAL plan executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const DS = require('../../src/run/done-summary.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');
const fs = require('node:fs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const RUN = 'test-run';
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: (await e.h.integration.list({})).integrations || [], steps: (await e.h.policy.list({})).rows, failures: [] });
const names = (out) => out.steps.map((s) => s.step + ':' + s.outcome);
const taskOf = (s, id) => s.tasks.find((t) => t.id === id);
const ownBranch = (s) => s.integrations.filter((i) => i.run_id === RUN && i.into_branch === `belay/integrate/${RUN}`).sort((a, b) => Number(b.seq) - Number(a.seq));

// An acceptance whose command counts its own runs in a file: the merged head's checks ran again if the count went up across the retry merge.
const counting = (e) => ({ commands: [{ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(e.dir + '/count.txt')}, 'x'); process.exit(0)`], timeout_ms: 20000 }] });
const runs = (e) => { try { return fs.readFileSync(e.dir + '/count.txt', 'utf8').length; } catch { return 0; } };

async function finish(e, F, file) {
  write(F.worktree.path, file, 'f\n'); commit(F.worktree.path, 'fix');
  await (await e.worker(F.lease.holder)).lease.release({ lease_id: F.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
}
async function judge(e, review, result, who) {
  const w = await e.worker(who);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, who);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
}

test('the gate reads merged work as not merged only for a done fix of its own chain that the deciding review held, not on the branch', () => {
  const BG = require('../../src/run/build-gate.cjs');
  const mk = (extra) => ({ id: 'F', repairs: 'X', state: 'done', run_id: RUN, integration: { state: 'not_merged' }, ...extra });
  const X = { id: 'X', run_id: RUN, state: 'done', integration: { state: 'merged' }, review: { state: 'holds', review_id: 'R' } };
  const R = { id: 'R', run_id: RUN, depends_on: ['F'], acceptance: { verdict: true } };
  const gate = (fix, other = {}) => BG.unmergedFixOf(other.x || X, { runId: RUN, byId: new Map([X, R, fix, { id: 'Y', run_id: RUN, state: 'done' }, ...(other.more || [])].map((t) => [t.id, t])) }, other.mf || null);
  assert.strictEqual(gate(mk({})).id, 'F');
  assert.strictEqual(gate(mk({ integration: { state: 'merged' } })), null, 'already on the branch');
  assert.strictEqual(gate(mk({ integration: null })), null, 'a task with no tree has nothing to merge');
  assert.strictEqual(gate(mk({ state: 'open' })), null, 'not done');
  assert.strictEqual(gate(mk({ follows_up: { root: 'X' } })), null, 'a follow-up is its own step');
  assert.strictEqual(gate(mk({ id: 'G' }), { more: [] }), null, 'a fix the deciding review did not judge');
  assert.strictEqual(gate(mk({ repairs: 'Y' }), { more: [] }), null, 'a fix of other work');
  assert.strictEqual(gate(mk({}), { mf: mk({}) }), null, 'the merge-side fix is retried on its own');
  assert.strictEqual(gate(mk({}), { x: { ...X, review: { state: 'pending', review_id: 'R' } } }), null);
});

test('multi-task review judged again refutes merged work: its held fix is merged by the plan, then the run is done', async () => {
  const e = await env('fm-multi');
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await workDone(e, PLAN, { builder: `builder-${i + 1}`, label: `w${i}`, create: { acceptance: counting(e) } })).work.id);
    const [a, b, c] = ids;
    const rv = await e.worker('rv');
    const R = await e.orch.task.create({ spec: 'review', depends_on: ids, acceptance: { verdict: true } });
    let as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK }, [c]: { verdict: 'holds' } } } });
    await e.orch.task.evaluate({ task_id: R.id, worktree: e.dir });
    const x = e.exec();
    await x.tick();
    let s = await snap(e);
    const fixB = s.tasks.find((t) => t.repairs === b);
    await finish(e, fixB, 'fix.txt');
    const RB = await e.orch.task.create({ spec: 'review the fix', depends_on: [fixB.id], acceptance: { verdict: true } });
    as = await e.orch.task.assign({ task_id: RB.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    await e.orch.task.evaluate({ task_id: RB.id, worktree: fixB.worktree.path });
    assert.strictEqual((await e.orch.integration.merge({ task_ids: [b, fixB.id] })).passed, true);
    // The review is judged again and now refutes A, which is merged.
    as = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { summary: 's2', verdicts: { [a]: { verdict: 'refuted', findings: BLOCK }, [b]: { verdict: 'holds' }, [c]: { verdict: 'holds' } } } });
    await e.orch.task.evaluate({ task_id: R.id, worktree: e.dir });
    const FA = await e.orch.task.fixFromReview({ review_id: R.id, repairs: a, worker_id: 'builder-1' });
    s = await snap(e);
    await finish(e, taskOf(s, FA.id), 'fixa.txt');
    const RA = await e.orch.task.create({ spec: 'review the fix of A', depends_on: [FA.id], acceptance: { verdict: true } });
    as = await e.orch.task.assign({ task_id: RA.id, worker_id: 'rv' });
    await rv.lease.release({ lease_id: as.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    await e.orch.task.evaluate({ task_id: RA.id, worktree: taskOf(s, FA.id).worktree.path });
    // Before the plan acts: A is on the branch without its fix, the run is not done, and the summary says the fix did not land.
    s = await snap(e);
    assert.strictEqual(taskOf(s, a).integration.state, 'merged');
    assert.notStrictEqual(taskOf(s, FA.id).integration && taskOf(s, FA.id).integration.state, 'merged');
    const sum = DS.summaryOf({ runId: RUN, all: s.tasks, byId: new Map(s.tasks.map((t) => [t.id, t])), tasks: s.tasks.filter((t) => t.run_id === RUN && t.state !== 'cancelled'), integrates: true });
    assert.deepStrictEqual(sum.not_merged.map((n) => n.id), [FA.id], 'the done record lists the fix that is not on the branch');
    assert.strictEqual(doneOf(s, PW.derive(s)), null, 'not done while the fix waits to merge');
    const before = runs(e);
    const out = await x.tick();
    assert.ok(names(out).some((n) => n.startsWith('integrate:')), names(out).join());
    s = await snap(e);
    assert.strictEqual(taskOf(s, FA.id).integration.state, 'merged', 'the fix is on the branch');
    const head = ownBranch(s)[0];
    assert.ok(['merged', 'evaluated'].includes(head.state) && head.passed === true, `the merged head's checks ran and passed: ${head.state} ${head.passed}`);
    assert.ok(runs(e) > before, 'the checks ran again on the merged head (the counting command ran during the retry)');
    assert.ok((head.merged || []).some((m) => m.task_id === FA.id));
    const d = doneOf(s, PW.derive(s));
    assert.ok(d, 'done after the fix landed');
    assert.deepStrictEqual(d.summary.not_merged, []);
  } finally { await e.close(); }
});

test('a second review refutes merged work: the plan-made fix, once re-reviewed and held, is merged by the plan', async () => {
  const e = await env('fm-single');
  try {
    const { work: X } = await workDone(e, PLAN, { create: { acceptance: counting(e) } });
    await e.worker('rv'); await e.worker('rv2');
    const x = e.exec();
    const R1 = (await x.tick()).steps.find((st) => st.step === 'review').row_ref.replace('task:', '');
    await judge(e, R1, { verdict: 'holds', summary: 'ok', findings: [] }, 'rv');
    assert.ok(names(await x.tick()).includes('integrate:done'));
    assert.strictEqual(taskOf(await snap(e), X.id).integration.state, 'merged');
    const R2 = await e.orch.task.create({ spec: 'second opinion', depends_on: [X.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: R2.id, worker_id: 'rv2' });
    await judge(e, R2.id, { verdict: 'refuted', summary: 'no', findings: BLOCK }, 'rv2');
    assert.ok(names(await x.tick()).includes('fix:done'), 'the plan makes the fix');
    let s = await snap(e);
    const F = s.tasks.find((t) => t.repairs === X.id);
    await finish(e, F, 'fix2.txt');
    await x.tick();
    const R4 = (await snap(e)).tasks.find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F.id));
    assert.ok(R4 && R4.lease, 're-reviewed');
    await judge(e, R4.id, { verdict: 'holds', summary: 'ok', findings: [] }, R4.lease.holder);
    s = await snap(e);
    assert.strictEqual(taskOf(s, X.id).review.state, 'holds');
    assert.strictEqual(doneOf(s, PW.derive(s)), null, 'not done while the held fix is not on the branch');
    const before = runs(e);
    assert.ok(names(await x.tick()).includes('integrate:done'));
    s = await snap(e);
    assert.strictEqual(taskOf(s, F.id).integration.state, 'merged');
    const head = ownBranch(s)[0];
    assert.ok(head.passed === true && (head.merged || []).some((m) => m.task_id === F.id), `passed ${head.passed}`);
    assert.ok(runs(e) > before, 'the merged head\'s checks ran again during the retry');
    const d = doneOf(s, PW.derive(s));
    assert.ok(d);
    assert.deepStrictEqual(d.summary.not_merged, []);
    assert.deepStrictEqual(names(await x.tick()).filter((n) => n.startsWith('integrate:')), [], 'nothing merges twice');
  } finally { await e.close(); }
});
