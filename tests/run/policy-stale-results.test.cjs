'use strict';
require('../helpers/tmp.cjs');
// policy-stale-results.test.cjs -- results marked stale (judged under an acceptance since amended) are no failure to fix: the plan takes no fix_eval
// on them. The REAL core and executor. A failed evaluation with no amend, and an amend followed by a fresh failed evaluation, still get the round.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const { env, stepRows, tasksNow, RUN, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const FAIL = { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] };
const FAIL2 = { commands: [{ argv: [process.execPath, '-e', 'process.exit(2)'], timeout_ms: 20000 }] };
const PLAN_FIX = { fix: 'builder' };
const PLAN = { review: { worker: 'rv' }, ...REST };

// The builder hands back; belay's release evaluation fails; the task is released.
async function failed(e, extra = {}) {
  const work = await e.orch.task.create({ spec: 'write a.txt', acceptance: FAIL, policy: PLAN });
  const w = await e.worker('builder-1');
  const a = await e.orch.task.assign({ task_id: work.id, worker_id: 'builder-1' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h', ...extra } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: work.id, worktree: e.dir, trigger: 'release' })).state, 'released');
  return work;
}
const steps = async (x) => (await x.tick()).steps.map((s) => [s.step, s.outcome]);
async function snapOf(e) {
  const tasks = await tasksNow(e);
  const st = (await e.h.policy.list({})).rows;
  return { runId: RUN, tasks, integrations: [], steps: st, roundSteps: st, failures: [], rounds: { caps: { max: 2, hard: null } } };
}

test('a failed release evaluation with no amend gets its fix round', async () => {
  const e = await env('stale-none');
  try {
    await failed(e);
    assert.deepStrictEqual(await steps(e.exec()), [['fix_eval', 'done']]);
  } finally { await e.close(); }
});

test('an acceptance-only amend of an escalated task: no fix_eval, no round spent', async () => {
  const e = await env('stale-amend');
  try {
    const work = await failed(e, { escalate: { kind: 'scope', reason: 'I changed b.txt' } });
    await e.orch.task.create({ id: work.id, amend: true, acceptance: PASS });
    const t = (await tasksNow(e)).find((x) => x.id === work.id);
    assert.strictEqual(t.results.stale, 'acceptance amended', 'the mark exists');
    { const ts = await tasksNow(e); const ex = PW.derive({ runId: RUN, tasks: ts, integrations: [], steps: (await e.h.policy.list({})).rows, failures: [], revisions: await PW.readRevisions(e.h.policy, RUN, ts) }); assert.ok(ex.filter((x) => x.exception === 'escalation').every((x) => x.lifted), 'the escalation is answered ' + JSON.stringify(ex.map((x) => [x.exception, x.task_id, x.lifted]))); }
    assert.deepStrictEqual(await steps(e.exec()), [], 'no fix_eval on the replaced acceptance');
    assert.deepStrictEqual(stepRows(e), []);
  } finally { await e.close(); }
});

test('the task left on stale results is named to the orchestrator by the stall check, not read as an evaluation out', async () => {
  const e = await env('stale-named');
  try {
    const work = await failed(e, { escalate: { kind: 'scope', reason: 'I changed b.txt' } });
    await e.orch.task.create({ id: work.id, amend: true, acceptance: PASS });
    await e.exec().tick();
    const snap = await snapOf(e);
    const t = snap.tasks.find((x) => x.id === work.id);
    const why = require('../../src/run/gate-facts.cjs').blockedBy({ ...snap, run: { id: RUN }, now: Date.now(), maxBuilds: 4 }).get(work.id);
    assert.strictEqual(why && why.code, 'not_checked', 'blocked_by names what is owed: ' + JSON.stringify(why));
    assert.strictEqual(require('../../src/run/policy-carried.cjs').evalPending(t), false, 'not an evaluation still out');
    const w = [{ id: 'builder-1', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
    const st = SQ.stallOf(snap, w, new Map());
    assert.ok(st && st.handed.includes(work.id), 'named: ' + JSON.stringify(st));
  } finally { await e.close(); }
});

test('an amend followed by a fresh failed evaluation gets its fix round again', async () => {
  const e = await env('stale-fresh');
  try {
    const work = await failed(e, { escalate: { kind: 'scope', reason: 'I changed b.txt' } });
    await e.orch.task.create({ id: work.id, amend: true, acceptance: FAIL2 });
    assert.strictEqual((await e.h.task.evaluate({ task_id: work.id, worktree: e.dir, trigger: 'release' })).state, 'released');
    const t = (await tasksNow(e)).find((x) => x.id === work.id);
    assert.ok(!t.results.stale, 'a fresh result carries no mark');
    assert.deepStrictEqual(await steps(e.exec()), [['fix_eval', 'done']]);
  } finally { await e.close(); }
});

test('a plan-only amend marks nothing stale and silences no failure: the round is still taken', async () => {
  const e = await env('stale-planonly');
  try {
    const work = await failed(e);
    await e.orch.task.create({ id: work.id, amend: true, policy: { ...PLAN, review: { worker: 'rv2' } } });
    const t = (await tasksNow(e)).find((x) => x.id === work.id);
    assert.ok(!t.results.stale, 'the results are still current');
    assert.deepStrictEqual(await steps(e.exec()), [['fix_eval', 'done']]);
  } finally { await e.close(); }
});

test('results marked stale give no fix_run after a lost evaluation was re-run; current ones still do', async () => {
  const e = await env('stale-fixrun');
  try {
    const work = await failed(e);
    await e.orch.task.create({ id: work.id, amend: true, acceptance: PASS });
    const RF = require('../../src/run/policy-rounds.cjs');
    const ts = await tasksNow(e);
    const x = ts.find((t) => t.id === work.id);
    const at = Number(x.handoff.at) + 1;
    const ctx = (tasks) => RF.ctxOf({ runId: RUN, now: Date.now(), tasks, caps: { max: 2, hard: null }, integrations: [],
      steps: [{ seq: 1, run_id: RUN, step: 'rerun_eval', task_id: work.id, outcome: 'done', at, finished_at: at }],
      failures: [{ task_id: work.id, code: 'E_X', written_at: at, seq: 1 }] });
    assert.strictEqual(RF.action(x, PLAN_FIX, ctx(ts)), null, 'no fix_run on stale results');
    const cur = { ...x, results: { ...x.results, stale: undefined, trigger: 'manual' } }; // not belay's own release evaluation: the lost-evaluation branch
    const a = RF.action(cur, PLAN_FIX, ctx(ts.map((t) => (t.id === work.id ? cur : t))));
    assert.ok(a && a.step === 'fix_run', 'current results: ' + JSON.stringify(a));
  } finally { await e.close(); }
});

test('a spec amend that repeats the acceptance still marks the results stale (ADR 0061: any amend), and the plan takes no fix_eval', async () => {
  const e = await env('stale-spec');
  try {
    const work = await failed(e, { escalate: { kind: 'scope', reason: 'I changed b.txt' } });
    await e.orch.task.create({ id: work.id, amend: true, acceptance: FAIL, spec: 'write a.txt, and say why' });
    const t = (await tasksNow(e)).find((x) => x.id === work.id);
    assert.strictEqual(t.results.stale, 'acceptance amended');
    assert.deepStrictEqual(await steps(e.exec()), []);
  } finally { await e.close(); }
});

test('the wait reason for a halted task is built by explain.cjs, per exception and state, and carries no list of its own', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/run/gate-facts.cjs'), 'utf8');
  assert.match(src, /text: EX\.reason\(haltsOf\(x\)\) \}/); // the replaced sentence said that what lifts it depends, for every state; tests/run/explain-lifts.test.cjs holds the words
  // each of these was said here once and was untrue in some state: a done task refuses cancel, amend, evaluate and re-assign
  assert.doesNotMatch(src, /cancelling the task lifts any/);
  assert.doesNotMatch(src, /an escalation also lifts on/);
  assert.doesNotMatch(src, /a plan amend lifts E1/);
  assert.doesNotMatch(src, /re-assign, cancel, amend or evaluate\)/);
});
