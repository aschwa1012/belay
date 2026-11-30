'use strict';
require('../helpers/tmp.cjs');
// policy-amend-follow-up.test.cjs - the first plan amend of a task belay made (a follow-up) lifts its escalation halt, as for any other task. A follow-up's
// versions carry no plan revision of their own (its plan is inherited), so the amend writes revision 1; the baseline at the fact is revision 0, not the
// amend's own. Part 1: the derive on hand-made versions, both directions. Part 2: the real core, git and executor, the sequence a run goes through.

const { test: nodeTest } = require('node:test');
const test0 = require('node:test').test;
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const EX = require('../../src/run/explain.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const test = guarded(nodeTest);
const RUN = 'r1';
const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const ESC = { kind: 'scope', reason: 'the bug is outside this task' };

// ---- part 1: the derive on versions as policy.revisions reads them (one global seq) ----
// A follow-up whose hand-back escalated, evaluated at 20. `revs`: the plan revision of each version in seq order; the one marked is the fact's own row.
function derived(revs, { factIndex, rowRev }) {
  const versions = revs.map((policy_rev, i) => ({ id: 'F', seq: 10 + i * 5, written_at: i <= factIndex ? 5 + i : 100 + i, policy_rev, evaluated_at: i === factIndex ? 20 : null }));
  const row = { id: 'F', seq: 10 + (revs.length - 1) * 5, run_id: RUN, state: 'done', policy: rowRev == null ? null : PLAN, policy_made: true, policy_rev: rowRev, depends_on: ['W'], repairs: null, review: null, integration: null,
    handoff: { by: 'b', at: 10, result: { escalate: ESC } }, results: { trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [] }, written_at: 50 };
  const parent = { id: 'W', seq: 1, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, review: null, integration: null, handoff: null, results: null, written_at: 40 };
  return PW.derive({ runId: RUN, tasks: [parent, { ...row, follows_up: 'W' }], integrations: [], steps: [], failures: [], revisions: [{ id: 'W', seq: 1, written_at: 40, policy_rev: 1, evaluated_at: null }, ...versions] })
    .filter((x) => x.exception === 'escalation' && x.task_id === 'F');
}

test0('a follow-up (versions with no revision) amended once: [null, null, null (fact), 1] is lifted', () => {
  const out = derived([null, null, null, 1], { factIndex: 2, rowRev: 1 });
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(!!out[0].lifted, true);
});

test0('an orchestrator-made task: [1, 1, 1 (fact), 2] is lifted', () => {
  const out = derived([1, 1, 1, 2], { factIndex: 2, rowRev: 2 });
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(!!out[0].lifted, true);
});

test0('no amend, no lift: [1 (fact)] and [null (fact)] stay halted; a halt never lifts by itself', () => {
  for (const [revs, rowRev] of [[[1], 1], [[null], null], [[null, null, null], null]]) {
    const out = derived(revs, { factIndex: revs.length - 1, rowRev });
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.ok(!out[0].lifted, `${JSON.stringify(revs)} is not lifted`);
  }
});

test0('an amend made BEFORE the fact does not lift a later halt: [null, 1, 1 (fact)] and [1, 2, 2 (fact)]', () => {
  for (const [revs, rowRev] of [[[null, 1, 1], 1], [[1, 2, 2], 2]]) {
    const out = derived(revs, { factIndex: 2, rowRev });
    assert.strictEqual(out.length, 1, JSON.stringify(out));
    assert.ok(!out[0].lifted, `${JSON.stringify(revs)} is not lifted`);
  }
});

test0('versions that were not read give no baseline and no lift', () => {
  const row = { id: 'F', seq: 30, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 2, depends_on: [], repairs: null, review: null, integration: null, handoff: { by: 'b', at: 10, result: { escalate: ESC } }, results: { trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [] }, written_at: 50 };
  const out = PW.derive({ runId: RUN, tasks: [row], integrations: [], steps: [], failures: [], revisions: [] }).filter((x) => x.exception === 'escalation');
  assert.ok(out.length === 1 && !out[0].lifted);
});

// ---- part 2: the real sequence ----
const nextMs = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
const stepNames = (out) => out.steps.map((s) => `${s.step} ${s.task_id || '-'} ${s.outcome}`);
const haltOf = (e, id) => { const snap = e.watcher.snapshot(); const ex = PW.derive({ ...snap, failures: snap.failures || [] }); return { halted: [...PW.haltedIds(ex, snap.tasks)].includes(id), lifted: ex.filter((x) => x.task_id === id).map((x) => !!x.lifted), words: EX.halts(ex, snap.tasks, M.RUN).filter((h) => h.task === id).map((h) => EX.phrase(h)) }; };

test('a plan-made follow-up that halted on an escalation: one plan amend lifts the halt and the plan takes its review', async () => {
  const e = await M.env({ label: 'amend-follow-up' });
  try {
    const { wt } = await F.held(e, { cap: 1 });
    await e.tick(); await e.tick(); // integrate the work, then the follow-up step
    const fu = (await F.followUps(e))[0];
    assert.ok(fu.policy_made === true && fu.policy_rev == null, 'the follow-up is belay-made and carries no revision of its own');
    F.write(wt, 'f.txt', 'f\n'); F.commit(wt, 'follow-up work');
    const l = M.leaseOf(e, fu.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f', escalate: ESC } });
    assert.strictEqual((await F.evalIn(e, fu.id, wt)).state, 'done');
    await e.poll();
    const before = haltOf(e, fu.id);
    assert.strictEqual(before.halted, true, 'the escalation halts the follow-up');
    assert.deepStrictEqual(stepNames(await e.tick()).filter((s) => / review /.test(s)), [], 'no step while it is halted');
    await nextMs();
    const a1 = await e.orch.task.create({ id: fu.id, amend: true, policy: F.PLAN });
    assert.strictEqual(a1.policy_rev, 1, 'the first amend writes revision 1');
    await e.poll();
    const after = haltOf(e, fu.id);
    assert.strictEqual(after.halted, false, `one amend lifts it: ${JSON.stringify(after)}`);
    assert.ok(after.lifted.includes(true));
    assert.ok(stepNames(await e.tick()).some((s) => s === `review ${fu.id} done`), 'the plan takes its review step');
  } finally { await e.close(); }
});

test('a halt does not lift with no amend, however many ticks pass', async () => {
  const e = await M.env({ label: 'amend-follow-up-none' });
  try {
    const { wt } = await F.held(e, { cap: 1 });
    await e.tick(); await e.tick();
    const fu = (await F.followUps(e))[0];
    F.write(wt, 'f.txt', 'f\n'); F.commit(wt, 'follow-up work');
    const l = M.leaseOf(e, fu.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f', escalate: ESC } });
    await F.evalIn(e, fu.id, wt);
    await e.poll();
    for (let i = 0; i < 3; i += 1) { await e.tick(); await e.poll(); }
    const h = haltOf(e, fu.id);
    assert.strictEqual(h.halted, true, JSON.stringify(h));
    assert.ok(h.lifted.every((x) => !x));
  } finally { await e.close(); }
});

test('control: an orchestrator-made task under the same plan lifts on one amend, as before', async () => {
  const e = await M.env({ label: 'amend-control' });
  try {
    await e.worker('rv');
    const t = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, policy: M.PLAN });
    await M.handBack(e, 'build-a', t, { branch: 'b', head: 'h', escalate: ESC });
    await e.poll();
    assert.strictEqual(haltOf(e, t.id).halted, true);
    await nextMs();
    await e.orch.task.create({ id: t.id, amend: true, policy: M.PLAN });
    await e.poll();
    assert.strictEqual(haltOf(e, t.id).halted, false);
  } finally { await e.close(); }
});

test('an amend made before the escalation does not lift a later halt of a follow-up', async () => {
  const e = await M.env({ label: 'amend-follow-up-early' });
  try {
    const { wt } = await F.held(e, { cap: 1 });
    await e.tick(); await e.tick();
    const fu = (await F.followUps(e))[0];
    await nextMs();
    await e.orch.task.create({ id: fu.id, amend: true, policy: F.PLAN }); // before the hand-back and its escalation
    F.write(wt, 'f.txt', 'f\n'); F.commit(wt, 'follow-up work');
    const l = M.leaseOf(e, fu.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f', escalate: ESC } });
    await F.evalIn(e, fu.id, wt);
    await e.poll();
    const h = haltOf(e, fu.id);
    assert.strictEqual(h.halted, true, `the earlier amend is the plan the fact happened under: ${JSON.stringify(h)}`);
  } finally { await e.close(); }
});

test('an amend of the follow-up\'s root work does not lift the follow-up\'s halt', async () => {
  const e = await M.env({ label: 'amend-root-work' });
  try {
    const { t, wt } = await F.held(e, { cap: 1 });
    await e.tick(); await e.tick();
    const fu = (await F.followUps(e))[0];
    F.write(wt, 'f.txt', 'f\n'); F.commit(wt, 'follow-up work');
    const l = M.leaseOf(e, fu.id);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f', escalate: ESC } });
    await F.evalIn(e, fu.id, wt);
    await e.poll();
    assert.strictEqual(haltOf(e, fu.id).halted, true);
    await nextMs();
    await e.orch.task.create({ id: t.id, amend: true, policy: F.PLAN }); // the work's plan, not the follow-up's
    await e.poll();
    const h = haltOf(e, fu.id);
    assert.strictEqual(h.halted, true, `the follow-up's halt stands: ${JSON.stringify(h)}`);
    assert.ok(h.lifted.every((x) => !x));
  } finally { await e.close(); }
});
