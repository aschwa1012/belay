'use strict';
require('../helpers/tmp.cjs');
// policy-fix-cap.test.cjs — a policy run with max_fix_rounds and no fix_hard_cap (a run with a timeout) stops fixing at the cap and
// raises the cap's exception, against the REAL core on a sandbox store. No model, no sleep.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { guarded } = require('../core/worktree-helpers.cjs');
const { createPolicyExecutor } = require('../../src/run/policy-exec.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const test = guarded(nodeTest);
const { openCore } = core('index.cjs');
const RUN = 'test-run';
const PLAN = { fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const refute = (n) => ({ verdict: 'refuted', summary: `r${n}`, findings: [{ severity: 'blocking', clause: 'a', note: `f${n}` }] });

async function capCase(attach, act = null) { // -> what the rounds made: the fix steps, the E2 wakes, the fix rows
  const dir = sandbox();
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, ...attach });
  const h = orch.harness();
  const workers = new Map();
  const worker = async (id) => {
    if (workers.has(id)) return workers.get(id);
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.set(id, c);
    return c;
  };
  const evaluate = (id) => h.task.evaluate({ task_id: id, worktree: dir, trigger: 'release' });
  const handIn = async (wid, task, result) => {
    const w = await worker(wid);
    const a = await orch.task.assign({ task_id: task.id, worker_id: wid });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
    return evaluate(task.id);
  };
  const x = createPolicyExecutor({ core: h, runId: RUN, assignFor: (s) => async (a) => s.task.assign(a), closeWaitMs: 0, identity: { pid: process.pid, created: 'own' } });
  x.arm();
  try {
    const work = await orch.task.create({ spec: 'w', acceptance: PASS, policy: PLAN });
    assert.strictEqual((await handIn('builder', work, { branch: 'b', head: 'h' })).state, 'done');
    const r0 = await orch.task.create({ spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
    await handIn('judge', r0, refute(0));
    let lastReview = r0.id;
    const fixSteps = [];
    let noticeTick = null;
    for (let round = 1; round <= 6; round++) {
      const a = await x.tick();
      const fix = a.steps.find((s) => s.step === 'fix');
      if (!fix) break;
      fixSteps.push(fix);
      if (fix.outcome !== 'done') { noticeTick = await x.tick(); break; }
      await handIn('builder', { id: fix.row_ref.replace('task:', '') }, { branch: 'b', head: `h${round}` });
      const b = await x.tick();
      const rr = b.steps.find((s) => s.step === 're_review');
      if (!rr) break;
      lastReview = rr.row_ref.replace('task:', '');
      await handIn('judge', { id: lastReview }, refute(round));
    }
    let afterTick = null;
    if (act) { await act({ orch, handIn, reviewId: lastReview, x, dir }); afterTick = await x.tick(); }
    const tasks = (await h.task.list({})).tasks;
    const steps = (await h.policy.list({})).rows;
    const revisions = await PW.readRevisions(h.policy, RUN, tasks);
    const ex = PW.derive({ runId: RUN, tasks, integrations: (await h.integration.list({})).integrations || [], steps, failures: [], revisions });
    const e2 = ex.filter((z) => z.exception === 'E2' && !z.lifted);
    const fixRows = tasks.filter((t) => t.repairs === work.id);
    const leaseOf = (id) => { const t = tasks.find((o) => o.id === id); return !!(t && t.lease && t.lease.holder); };
    const errorOf = (ref) => String((steps.find((z) => z.step === 'fix' && z.row_ref === ref) || {}).error || '');
    return { afterTick, errorOf, fixSteps, noticeTick, e2, fixRows, leaseOf, tasks };
  } finally {
    await x.close();
    for (const c of workers.values()) await c.close();
    try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
  }
}

test('no hard cap: max_fix_rounds 2 makes two fixes, then the derived E2 wakes', async () => {
  const r = await capCase({ max_fix_rounds: 2 });
  assert.deepStrictEqual(r.fixSteps.map((s) => s.outcome), ['done', 'done']);
  assert.strictEqual(r.e2.length, 1);
});

test('hard cap 5, max_fix_rounds 2: two fixes, then the plan stops and E2 wakes; the hard cap is not the limit', async () => {
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
  assert.deepStrictEqual(r.fixSteps.map((s) => s.outcome), ['done', 'done']);
  assert.strictEqual(r.fixRows.length, 2);
  assert.strictEqual(r.e2.length, 1);
  assert.match(r.e2[0].detail ? JSON.stringify(r.e2[0].detail) : '', /2/);
});

test('the default hard cap nobody set: the plan still stops at max_fix_rounds with E2, makes no fix past it, and the wake states no cap; the orchestrator can still add one', async () => {
  const SRC = 'default, no run timeout';
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: SRC });
  assert.deepStrictEqual(r.fixSteps.map((s) => s.outcome), ['done', 'done'], 'the plan made two rounds and no third by itself');
  assert.strictEqual(r.fixRows.length, 2);
  assert.strictEqual(r.e2.length, 1);
  assert.deepStrictEqual([r.e2[0].detail.used, r.e2[0].detail.max, r.e2[0].detail.hard, r.e2[0].detail.hard_left], [2, 2, null, null], 'no hard cap is stated: the default is not a limit');
  assert.ok(!/Hard cap/i.test(PW.textOf(r.e2[0])), PW.textOf(r.e2[0]));
  let made = null;
  await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: SRC }, async ({ orch, reviewId }) => { made = await orch.task.fixFromReview({ review_id: reviewId }); });
  assert.ok(made && made.id, 'the orchestrator\'s own fix_from_review past the limit is made');
});

test('the E2 wake for a run with only the default cap states no cap, inside 221 bytes at 64-character ids', () => {
  const id = (c) => c.repeat(64);
  const e = { exception: 'E2', task_id: id('a'), trigger: { table: 'task', id: id('b'), seq: 1234567 }, field: 'fix', detail: { review: id('b'), titles: ['a finding title of about forty-eight characters 1'], used: 12, max: 12, hard: null, hard_left: null } };
  const text = PW.wakeOf(e).text;
  assert.ok(Buffer.byteLength(text) <= 221 && !/Hard cap/.test(text) && text.includes('Fix cap reached (12 used of 12).') && text.includes('fix_from_review adds one'), text);
});

test('max_fix_rounds 0 with a hard cap: no fix is made and the refuted review wakes E2', async () => {
  const r = await capCase({ max_fix_rounds: 0, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
  assert.deepStrictEqual(r.fixSteps, []);
  assert.strictEqual(r.fixRows.length, 0);
  assert.strictEqual(r.e2.length, 1);
});

test('max_fix_rounds at or above the hard cap: E2 at rounds_left 0 after the last allowed fix', async () => {
  const r = await capCase({ max_fix_rounds: 3, fix_hard_cap: 2, fix_hard_cap_source: 'run spec' });
  assert.deepStrictEqual(r.fixSteps.map((s) => s.outcome), ['done', 'done']);
  assert.strictEqual(r.fixRows.length, 2);
  assert.strictEqual(r.e2.length, 1);
});

const VERDICT_HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };

test('defaults 2 and 5: the plan stops and wakes E2; the orchestrator takes one more round with fix_from_review and the plan carries it on (re_review, a hold, integrate)', async () => {
  let made = null; let first = null; let second = null; const after = {};
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' }, async ({ orch, handIn, reviewId, x }) => {
    made = await orch.task.fixFromReview({ review_id: reviewId });
    await handIn('builder', { id: made.id }, { branch: 'b', head: 'h9' });
    first = await x.tick();
    const rr = first.steps.find((z) => z.step === 're_review');
    await handIn('judge', { id: rr.row_ref.replace('task:', '') }, VERDICT_HOLDS);
    const planned = async (id) => { const ts = (await orch.task.list({})).tasks; return !!PW.policyOf(ts.find((t) => t.id === id), new Map(ts.map((t) => [t.id, t]))); };
    after.held = { fix: await planned(made.id), review: await planned(rr.row_ref.replace('task:', '')), integrated: false };
    second = await x.tick();
    after.held.integrated = second.steps.some((z) => z.step === 'integrate');
  });
  assert.deepStrictEqual(r.fixSteps.map((z) => z.outcome), ['done', 'done'], 'the plan made two rounds and stopped');
  assert.match(String(made.fix_notice), /past max_fix_rounds 2/);
  assert.deepStrictEqual(first.steps.map((z) => z.step), ['re_review'], 'the orchestrator\'s fix is re-reviewed by the plan');
  assert.deepStrictEqual(second.steps.map((z) => z.step), ['integrate'], 'a hold on it is merged by the plan');
  assert.strictEqual(r.e2.length, 0, 'no exception on the way');
  assert.deepStrictEqual(after.held, { fix: true, review: true, integrated: true }, 'the fix and its re-review keep the plan after a hold, so their hand-backs wake nothing');
});

test('the orchestrator\'s extra round refuted again: E2 wakes again at 3 used of 2, naming what the hard cap still allows', async () => {
  let refutedPlans = null; let made = null;
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' }, async ({ orch, handIn, reviewId, x }) => {
    made = await orch.task.fixFromReview({ review_id: reviewId });
    await handIn('builder', { id: made.id }, { branch: 'b', head: 'h9' });
    const rr = (await x.tick()).steps.find((z) => z.step === 're_review');
    await handIn('judge', { id: rr.row_ref.replace('task:', '') }, refute(9));
    await x.tick();
    const ts = (await orch.task.list({})).tasks; const by = new Map(ts.map((t) => [t.id, t]));
    refutedPlans = [PW.policyOf(by.get(made.id), by), PW.policyOf(by.get(rr.row_ref.replace('task:', '')), by)].map((p) => !!p);
  });
  assert.deepStrictEqual(refutedPlans, [true, true], 'the fix and its re-review keep the plan after a refutation too: nothing in them reads as unplanned');
  assert.strictEqual(r.e2.length, 1);
  assert.deepStrictEqual([r.e2[0].detail.used, r.e2[0].detail.max, r.e2[0].detail.hard, r.e2[0].detail.hard_left], [3, 2, 5, 2]);
  assert.match(PW.textOf(r.e2[0]), /Fix cap reached \(3 used of 2\)\. Hard cap 5, 2 left; fix_from_review adds one; plan assigns unless worker_id\./);
});

test('the E2 text says a further fix is possible, how many the hard cap allows, and when none is', () => {
  const e = (detail) => ({ exception: 'E2', task_id: 'W', trigger: { table: 'task', id: 'R', seq: 1 }, field: 'fix', detail });
  assert.match(PW.textOf(e({ used: 2, max: 2, hard: 5, hard_left: 3 })), /\(2 used of 2\)\. Hard cap 5, 3 left; fix_from_review adds one; plan assigns unless worker_id\./);
  assert.match(PW.textOf(e({ used: 5, max: 5, hard: 5, hard_left: 0 })), /\(5 used of 5\)\. Hard cap 5 spent: no further fix is possible\./);
  assert.match(PW.textOf(e({ used: 2, max: 2, hard: null, hard_left: null })), /\(2 used of 2\)\. fix_from_review adds one; plan assigns unless worker_id\./);
});

test('only a fix that answers the deciding refutation of planned work in the same run takes its plan', () => {
  const PLANNED = { build: { worker: 'b' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
  const work = { id: 'W', run_id: 'r1', policy: PLANNED, depends_on: [], repairs: null, review: { state: 'refuted', review_id: 'R1' } };
  const rev = (id, of) => ({ id, run_id: 'r1', policy: null, depends_on: [of], acceptance: { verdict: true } });
  const fix = (extra) => ({ id: 'F', run_id: 'r1', policy: null, depends_on: ['W'], repairs: 'W', ...extra });
  const planOf = (f, w = work) => PW.policyOf(f, new Map([[w.id, w], [f.id, f], ['R1', rev('R1', 'W')], ['R0', rev('R0', 'W')], ['RX', rev('RX', 'OTHER')]]));
  assert.ok(planOf(fix({ answers: ['R1'] })), 'answers the deciding refutation');
  assert.strictEqual(planOf(fix({})), null, 'a plain task with repairs');
  assert.strictEqual(planOf(fix({ answers: ['R0'] })), null, 'answers an earlier refutation, the work has moved on to R1 and the fix has no review of its own');
  const withReview = new Map([['W', work], ['F', fix({ answers: ['R0'] })], ['R0', rev('R0', 'W')], ['R1', rev('R1', 'W')], ['RF', rev('RF', 'F')]]);
  assert.ok(PW.policyOf(withReview.get('F'), withReview), 'a fix with a live review of its own is in step: it keeps the plan after the verdict');
  assert.strictEqual(planOf(fix({ answers: ['RX'] })), null, 'answers a review of other work');
  assert.strictEqual(planOf(fix({ answers: ['nope'] })), null, 'answers a row that is not a review of the work');
  assert.strictEqual(planOf(fix({ answers: ['R1'], run_id: 'r0' })), null, 'a fix made in another run');
  const holdsNow = { ...work, review: { state: 'holds', review_id: 'RF' } };
  assert.strictEqual(planOf(fix({ answers: ['R1'] }), holdsNow), null, 'the work moved on and the fix has no review of its own: settled, not the plan\'s');
  const reviewed = new Map([['W', holdsNow], ['F', fix({ answers: ['R1'] })], ['R1', rev('R1', 'W')], ['RF', rev('RF', 'F')]]);
  assert.ok(PW.policyOf(reviewed.get('F'), reviewed), 'after the verdict, with a review of its own, the fix keeps the plan');
  const cancelled = new Map([...reviewed, ['RF', { ...rev('RF', 'F'), state: 'cancelled' }]]);
  assert.strictEqual(PW.policyOf(cancelled.get('F'), cancelled), null, 'a cancelled review is not a live one');
});

test('the orchestrator makes a fix past max_fix_rounds and cancels it: no further step runs', async () => {
  const r = await capCase({ max_fix_rounds: 1, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' }, async ({ orch, reviewId }) => {
    const made = await orch.task.fixFromReview({ review_id: reviewId });
    await orch.task.cancel({ task_id: made.id });
  });
  assert.deepStrictEqual(r.afterTick.steps, []);
});

test('a fix the orchestrator made and did not assign: the plan assigns it to its builder, as it does a round it made', async () => {
  let made = null;
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' }, async ({ orch, reviewId }) => { made = await orch.task.fixFromReview({ review_id: reviewId }); });
  assert.deepStrictEqual(r.afterTick.steps.map((z) => [z.step, z.outcome]), [['fix', 'done']], 'the tick after the orchestrator made the fix assigns it');
  assert.strictEqual(r.leaseOf(made.id), true, 'a worker holds the fix');
  assert.strictEqual(r.fixRows.length, 3, 'no second fix was made');
});

test('the E2 line keeps its counts and its guidance at 64-character ids and a 7-digit seq, inside 221 bytes', () => {
  const id = (c) => c.repeat(64);
  const e = { exception: 'E2', task_id: id('a'), trigger: { table: 'task', id: id('b'), seq: 1234567 }, field: 'fix', detail: { review: id('b'), titles: ['a finding title of about forty-eight characters 1', 'a finding title of about forty-eight characters 2'], used: 12, max: 12, hard: 20, hard_left: 8 } };
  const text = PW.wakeOf(e).text;
  assert.ok(Buffer.byteLength(text) <= 221, Buffer.byteLength(text) + ': ' + text);
  assert.ok(text.includes('Fix cap reached (12 used of 12).'), text);
  assert.ok(text.includes('Hard cap 20, 8 left; fix_from_review adds one; plan assigns unless worker_id.'), text);
  assert.ok(text.endsWith(' Halted.'), text);
  const spent = PW.wakeOf({ ...e, detail: { ...e.detail, hard_left: 0 } }).text;
  assert.ok(spent.includes('Hard cap 20 spent: no further fix is possible.') && Buffer.byteLength(spent) <= 221, spent);
});

test('a plan with no fix step: the E1 says to make the fix with fix_from_review and assign it', () => {
  const e = { exception: 'E1', task_id: 'W', trigger: { table: 'task', id: 'R', seq: 3 }, field: 'fix', detail: { review: 'R', titles: [] } };
  assert.match(PW.wakeOf(e).text, /The plan has no fix step for this\. fix_from_review makes the fix; assign it\. Halted\.$/);
});

test('the orchestrator names a worker: the fix is leased to it, the plan stands down, and the builder is never sent the task', async () => {
  let made = null;
  const r = await capCase({ max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' }, async ({ orch, reviewId, dir }) => {
    made = await orch.task.fixFromReview({ review_id: reviewId });
    await orch.worker.write({ id: 'named', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-named', last_event_at: Date.now(), worktree: dir });
    await orch.task.assign({ task_id: made.id, worker_id: 'named' });
  });
  assert.deepStrictEqual(r.afterTick.steps, [], 'the plan has nothing to do for a fix somebody holds');
  const row = r.tasks.find((t) => t.id === made.id);
  assert.strictEqual(row.lease.holder, 'named');
  assert.strictEqual(r.fixRows.length, 3);
});

test('an older fix whose work has moved on and that has no review of its own takes no plan: no step, no exception (an upgrade mid-run)', () => {
  const { due } = require('../../src/run/policy-exec.cjs');
  const PLANNED = { build: { worker: 'b' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
  const rel = { trigger: 'release', evaluated_at: 5, executable: true, passed: true, checks: [] };
  const verdictRes = (passed) => ({ ...rel, passed, checks: [{ kind: 'verdict', executable: true, passed, detail: { verdict: passed ? 'holds' : 'refuted', summary: 's', findings: [] } }] });
  let seq = 10;
  const row = (id, over = {}) => ({ id, seq: seq++, run_id: 'r1', state: 'done', policy: null, policy_rev: null, depends_on: [], repairs: null, lease: null, review: null, integration: null, acceptance: {}, results: rel, handoff: { by: 'b', at: 1 }, ...over });
  const W = row('W', { policy: PLANNED, policy_rev: 1, review: { state: 'holds', review_id: 'R9', rounds_left: 1 } });
  const R1 = row('R1', { depends_on: ['W'], acceptance: { verdict: true }, results: verdictRes(false), handoff: { by: 'rv', at: 2 } });
  const R9 = row('R9', { depends_on: ['W'], acceptance: { verdict: true }, results: verdictRes(true), handoff: { by: 'rv', at: 3 } });
  const F = row('F', { repairs: 'W', depends_on: ['W'], answers: ['R1'] }); // made earlier in the run by hand, done, never reviewed by a task of its own
  const tasks = [W, R1, R9, F];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  assert.strictEqual(PW.policyOf(F, byId), null, 'the work moved on: the old fix is not the plan\'s');
  const steps = due({ runId: 'r1', tasks, integrations: [], steps: [], rounds: null, failures: [] });
  assert.deepStrictEqual(steps.filter((z) => z.task_id === 'W' && z.step === 're_review'), [], 'no re_review on it');
  assert.deepStrictEqual(PW.derive({ runId: 'r1', tasks, integrations: [], steps: [], failures: [] }).filter((z) => z.trigger && z.trigger.id === 'F'), [], 'and no exception about it');
  // the same fix while the work still stands refuted at the review it answered is in step: it takes the plan
  const W2 = { ...W, review: { state: 'refuted', review_id: 'R1', rounds_left: 1 } };
  assert.ok(PW.policyOf(F, new Map([[W2.id, W2], [R1.id, R1], [F.id, F]])), 'in step with the work');
});
