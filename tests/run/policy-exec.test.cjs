'use strict';
require('../helpers/tmp.cjs');
// policy-exec.test.cjs — ADR 0072 decisions 1, 6 and 8: the policy executor's three v1 steps (fix to the builder, re_review to the
// refuter, integrate on a hold), its claim-first rule, the pause, the halt, a restart between a claim and its effect, the orchestrator
// acting first, and the close. The core is a scripted in-memory stand-in with the real claim semantics (one row per trigger, a claim
// finished once, a stamped view only for an open claim); no model, no process, no sleep. Each effect the stand-in records names the claim
// it was made under, so a test can say which step made which call.

const test = require('node:test');
const assert = require('node:assert');
const { createPolicyExecutor } = require('../../src/run/policy-exec.cjs');

const RUN = 'r1';
const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
let nextSeq = 100;
const task = (id, over = {}) => ({ id, seq: nextSeq++, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acceptance: {}, written_at: 50, ...over });
const rel = (over = {}) => ({ trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [], ...over });
const by = (w) => ({ by: w, at: 10 });
const verdict = (holds) => ({ kind: 'verdict', executable: true, passed: holds, detail: { verdict: holds ? 'holds' : 'refuted', summary: 's', findings: [] } });const review = (id, work, rv = 'rv', holds = false) => task(id, { state: holds ? 'done' : 'released', depends_on: [work], acceptance: { verdict: true }, handoff: by(rv), results: rel({ passed: holds, checks: [verdict(holds)] }), spec: 'Review the work.' });
const work = (id, rv, over = {}) => task(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: by('b1'), results: rel(), review: rv, ...over });
const refuted = (rid = 'R') => ({ state: 'refuted', review_id: rid, rounds_left: 1 });
const idle = (id) => ({ id, state: 'idle', substrate: 'claude-code', pid_alive: true });
const err = (code, message) => Object.assign(new Error(message), { code });

// The stand-in. `s.calls` is every call as { m, step } (step: the claim seq of a stamped call, else null).
function store({ tasks = [], steps = [], integrations = [], workers = [idle('b1'), idle('rv')], run = { id: RUN, paused_at: null, ended_at: null } } = {}) {
  const s = { tasks, integrations, workers, run, calls: [], rows: steps.map((r) => ({ ...r })), script: {}, madeSeq: 0 };
  const rec = (m, step = null, args) => s.calls.push({ m, step, args });
  const keyOf = (r) => `${r.step}|${r.trigger_table}|${r.trigger_id}|${r.trigger_seq}`;
  s.row = (seq) => s.rows.find((r) => r.seq === seq);
  const open = (seq) => { const r = s.row(seq); if (!r || r.outcome !== 'started') throw err('E_ARGS', `step ${seq} is not an open claim`); return r; };
  const reads = (step) => ({
    task: {
      list: async () => { rec('task.list', step); return { tasks: s.tasks }; },
      get: async (a) => { rec('task.get', step); return s.tasks.find((t) => t.id === a.task_id); },
      fixFromReview: async (a) => { rec('task.fixFromReview', step, a); return s.script.fix ? s.script.fix(a) : { id: 'F1', seq: 900 }; },
      create: async (a) => { rec('task.create', step, a); return s.script.create ? s.script.create(a) : { id: 'RR1', seq: 901 }; },
      assign: async (a) => { rec('task.assign', step, a); return s.script.assign ? s.script.assign(a) : { delivered: { sent: true }, new_lease: { id: 'L1' } }; },
    },
    integration: { merge: async (a) => { rec('integration.merge', step, a); return s.script.merge ? s.script.merge(a) : { id: 'I1', state: 'merged', passed: true }; } },
    worker: { list: async () => { rec('worker.list', step); return { workers: s.workers }; } },
  });
  s.core = {
    ...reads(null),
    run: { get: async () => { rec('run.get'); return { run: s.run }; } },
    integration: { list: async () => { rec('integration.list'); return { integrations: s.integrations }; }, merge: async () => { throw err('E_ROLE', 'not stamped'); } },
    policy: {
      list: async () => { rec('policy.list'); return { rows: s.rows.slice() }; },
      claim: async (a) => {
        rec('policy.claim', null, a);
        const row = { seq: s.rows.length + 1, run_id: RUN, task_id: a.task_id || null, step: a.step, trigger_table: a.trigger.table, trigger_id: a.trigger.id, trigger_seq: a.trigger.seq, policy_rev: a.policy_rev ?? null, outcome: 'started', worker_id: a.worker_id || null };
        const there = s.rows.find((r) => keyOf(r) === keyOf(row));
        if (there && there.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(there.error || '')) { Object.assign(there, { outcome: 'started', error: null, row_ref: null, finished_at: null }); return { row: there, existing: false }; } // core/policy-steps.cjs: a skipped claim is reopened
        if (there) return { row: there, existing: true };
        s.rows.push(row);
        return { row, existing: false };
      },
      finish: async (a) => {
        rec('policy.finish', null, a);
        const r = open(a.seq);
        if ((a.outcome === 'done' || a.outcome === 'superseded') && !a.row_ref) throw err('E_ARGS', 'row_ref needed');
        if ((a.outcome === 'exception' || a.outcome === 'skipped') && !a.error) throw err('E_ARGS', 'error needed');
        Object.assign(r, { outcome: a.outcome, row_ref: a.row_ref || null, error: a.error || null, finished_at: 1000 });
        return { row: r };
      },
    },
    policyAs: (seq) => { open(seq); return Object.freeze(reads(seq)); },
  };
  s.assignFor = (stepCore) => async (a) => stepCore.task.assign(a); // the adapter's assign, over the stamped view
  s.exec = (extra = {}) => { const e = createPolicyExecutor({ core: s.core, runId: RUN, assignFor: s.assignFor, closeWaitMs: 0, identity: { pid: process.pid, created: 't' }, ...extra }); e.arm(); return e; };
  s.writes = () => s.calls.filter((c) => ['task.fixFromReview', 'task.create', 'task.assign', 'integration.merge', 'policy.claim'].includes(c.m));
  s.noneStarted = () => assert.deepStrictEqual(s.rows.filter((r) => r.outcome === 'started'), [], 'no claim is left started');
  return s;
}

// W refuted by R (builder b1, refuter rv).
const refutedWork = (extra = {}) => store({ tasks: [work('W', refuted()), review('R', 'W')], ...extra });

test('fix: a refuted review is claimed, the fix is made under the claim and assigned to the builder, and the claim names the fix', async () => {
  const s = refutedWork();
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome, x.row_ref]), [['fix', 'done', 'task:F1']]);
  const claim = s.calls.find((c) => c.m === 'policy.claim');
  assert.deepStrictEqual(claim.args.trigger, { table: 'task', id: 'R', seq: s.tasks[1].seq });
  assert.strictEqual(claim.args.policy_rev, 1);
  const fixCall = s.calls.find((c) => c.m === 'task.fixFromReview');
  assert.deepStrictEqual([fixCall.step, fixCall.args], [1, { review_id: 'R' }], 'made under the claim, with nothing but the review');
  const as = s.calls.find((c) => c.m === 'task.assign');
  assert.deepStrictEqual([as.step, as.args], [1, { task_id: 'F1', worker_id: 'b1' }], 'to the one who built what was judged');
  assert.strictEqual(s.row(1).outcome, 'done');
  s.noneStarted();
});

test('fix: a review of several works is asked for the work the step is for (repairs), so another work\'s fix is never the one assigned', async () => {
  const R = review('R', 'A'); R.depends_on = ['A', 'W'];
  const s = store({ tasks: [work('A', null), work('W', refuted()), R] });
  await s.exec().tick();
  const fixCall = s.calls.find((c) => c.m === 'task.fixFromReview');
  assert.deepStrictEqual(fixCall.args, { review_id: 'R', repairs: 'W' });
});

test('level-triggered: the next pass finds the trigger taken and writes nothing', async () => {
  const s = refutedWork();
  const e = s.exec();
  await e.tick();
  const before = s.writes().length;
  const out = await e.tick();
  assert.deepStrictEqual(out.steps, []);
  assert.strictEqual(s.writes().length, before, 'no second claim and no second effect');
});

test('no plan, nothing armed: the executor reads nothing; armed with no plan on any task: only the two reads', async () => {
  const s = refutedWork();
  const idleExec = createPolicyExecutor({ core: s.core, runId: RUN, assignFor: s.assignFor });
  assert.strictEqual(await idleExec.tick(), null);
  assert.strictEqual(s.calls.length, 0, 'unarmed: no core call at all');
  const n = store({ tasks: [task('A', { state: 'done' })] });
  await n.exec().tick();
  assert.deepStrictEqual(n.calls.map((c) => c.m), ['policy.list', 'task.list']);
});

test('re_review: a done fix with no review gets one that depends on it, assigned to the worker that refuted', async () => {
  const W = work('W', { state: 'pending', review_id: 'R', rounds_left: 1 });
  const F = task('F1', { state: 'done', repairs: 'W', acted_by: 'policy', depends_on: ['W'], handoff: by('b1'), results: rel(), answers: ['R'] });
  const s = store({ tasks: [W, review('R', 'W'), F] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome, x.row_ref]), [['re_review', 'done', 'task:RR1']]);
  const made = s.calls.find((c) => c.m === 'task.create');
  assert.deepStrictEqual([made.args.depends_on, made.args.acceptance], [['F1'], { verdict: true }]);
  assert.strictEqual(made.step, 1);
  assert.deepStrictEqual(s.calls.find((c) => c.m === 'task.assign').args, { task_id: 'RR1', worker_id: 'rv' }, 'to the refuter, not the builder');
  s.noneStarted();
});

test('re_review: a review of the fix that already exists is the orchestrator\'s, and the step is superseded by it', async () => {
  const W = work('W', { state: 'pending', review_id: 'R', rounds_left: 1 });
  const F = task('F1', { state: 'done', repairs: 'W', acted_by: 'policy', depends_on: ['W'], handoff: by('b1'), results: rel(), answers: ['R'] });
  const mine = task('RX', { state: 'open', depends_on: ['F1'], acceptance: { verdict: true } });
  // the review appears after the pass read the list: the pass's read is the first, the recheck after the claim the second; the claim is taken, then the step's own fresh read (the third) finds it
  const s = store({ tasks: [W, review('R', 'W'), F] });
  const list = s.core.task.list;
  let n = 0;
  s.core.task.list = async (a) => { const r = await list(a); n += 1; if (n <= 2) return r; return { tasks: [...r.tasks, mine] }; };
  const reads = s.core.policyAs;
  s.core.policyAs = (seq) => { const v = reads(seq); return Object.freeze({ ...v, task: { ...v.task, list: s.core.task.list } }); };
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome, x.row_ref]), [['re_review', 'superseded', 'task:RX']]);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.create').length, 0, 'it made no second review');
});

test('integrate: a held, done, unmerged work is merged with its done fixes and nothing else, into no named branch', async () => {
  const F = task('F1', { state: 'done', repairs: 'W', acted_by: 'policy', depends_on: ['W'] });
  const s = store({ tasks: [work('W', { state: 'holds', review_id: 'R2', rounds_left: 1 }), review('R2', 'F1', 'rv', true), F] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome, x.row_ref]), [['integrate', 'done', 'integration:I1']]);
  const m = s.calls.find((c) => c.m === 'integration.merge');
  assert.deepStrictEqual([m.step, m.args], [1, { task_ids: ['W', 'F1'] }], 'no into, force, approval or take_over');
  s.noneStarted();
});

test('integrate: a conflict is a finished step naming its row; a failed merge and failed checks are exceptions that keep the row', async () => {
  for (const [row, outcome, plan = PLAN] of [[{ id: 'I1', state: 'conflict', conflict: { files: ['a'] } }, 'done'], [{ id: 'I1', state: 'failed', error: { message: 'x' } }, 'exception'], [{ id: 'I1', state: 'merged', passed: false }, 'exception', { ...PLAN, fix: undefined }], [{ id: 'I1', state: 'evaluated', passed: false }, 'done']]) { // failed checks are an exception only when the plan has no fix step to take them as a round
    const s = store({ tasks: [work('W', { state: 'holds', review_id: 'R2', rounds_left: 1 }, { policy: plan }), review('R2', 'W', 'rv', true)] });
    s.script.merge = async () => row;
    const out = await s.exec().tick();
    assert.deepStrictEqual([out.steps[0].outcome, out.steps[0].row_ref], [outcome, 'integration:I1'], row.state);
    s.noneStarted();
  }
});

test('integrate waits for a dependency that has not landed, and takes it when it has', async () => {
  const D = work('D', { state: 'holds', review_id: 'R1', rounds_left: 1 }, { integration: { state: 'not_merged' } });
  const W = work('W', { state: 'holds', review_id: 'R2', rounds_left: 1 }, { depends_on: ['D'] });
  const s = store({ tasks: [D, W, review('R1', 'D', 'rv', true), review('R2', 'W', 'rv', true)] });
  const e = s.exec();
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step]), [['D', 'integrate']], 'D lands first; W waits for it');
  D.integration = { state: 'merged' };
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.task_id, x.step]), [['W', 'integrate']]);
});

test('pause: a paused run takes no claim; at resume one pass takes the triggers that arrived, in row order', async () => {
  const W1 = work('W1', refuted('R1'), { handoff: by('b1') });
  const W2 = work('W2', refuted('R2'), { handoff: by('b2') });
  const R2 = review('R2', 'W2'); const R1 = review('R1', 'W1'); // R2 was written first
  const s = store({ tasks: [W1, W2, R2, R1], workers: [idle('b1'), idle('b2'), idle('rv')] });
  s.run.paused_at = 5;
  const e = s.exec();
  const held = await e.tick();
  assert.strictEqual(held.held, 'paused');
  assert.deepStrictEqual(s.writes(), [], 'nothing claimed, nothing made');
  s.run.paused_at = null;
  const out = await e.tick();
  assert.deepStrictEqual(out.steps.map((x) => x.task_id), ['W2', 'W1'], 'in the order the triggers were written');
  s.noneStarted();
});

test('pause: a pause that begins mid-pass stops the next claim; an ended run takes none', async () => {
  const s = store({ tasks: [work('W1', refuted('R1')), review('R1', 'W1'), work('W2', refuted('R2'), { handoff: by('b2') }), review('R2', 'W2')], workers: [idle('b1'), idle('b2'), idle('rv')] });
  s.script.fix = async () => { s.run.paused_at = 9; return { id: 'F1' }; };
  const out = await s.exec().tick();
  assert.strictEqual(out.steps.length, 1);
  assert.strictEqual(out.held, 'paused');
  const e = store({ tasks: [work('W', refuted()), review('R', 'W')], run: { id: RUN, paused_at: null, ended_at: 7 } });
  assert.strictEqual((await e.exec().tick()).held, 'ended');
  assert.deepStrictEqual(e.writes(), []);
});

test('halt: a task with a failed step takes no further step until a later row of its own lifts the halt', async () => {
  const W = work('W', refuted(), { written_at: 50 });
  const failed = { seq: 1, run_id: RUN, task_id: 'W', step: 're_review', trigger_table: 'task', trigger_id: 'Z', trigger_seq: 1, outcome: 'exception', error: 'boom', policy_rev: 1, at: 60, finished_at: 61 };
  const s = store({ tasks: [W, review('R', 'W')], steps: [failed] });
  const e = s.exec();
  assert.deepStrictEqual((await e.tick()).steps, [], 'halted');
  assert.deepStrictEqual(s.writes(), []);
  W.policy_rev = 2; // the orchestrator amended the plan
  assert.deepStrictEqual((await e.tick()).steps.map((x) => x.step), ['fix']);
});

test('halt: a step that fails halts the task for the rest of the pass', async () => {
  const W = work('W', refuted());
  const R0 = review('R0', 'W'); // an older refutation of W, written first: the done fix answers it, so its re_review is due
  const R = review('R', 'W'); // the current refutation, which no fix answers: its fix is due, and sorts before the re_review
  const F = task('F1', { state: 'done', repairs: 'W', acted_by: 'policy', depends_on: ['W'], results: rel(), handoff: by('b1'), answers: ['R0'] });
  const s = store({ tasks: [W, R0, R, F] }); // a fix is due and so is a re_review: the first fails
  s.script.fix = async () => { throw err('E_PRECONDITION', 'no'); };
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['fix', 'exception']], 'the re_review on the same task is not taken');
});

test('halt: a halt recorded on another task while the pass runs stops the step of that task that was due when the pass began', async () => {
  const W = work('W', refuted('RW'), { written_at: 50 });
  const V = work('V', refuted('RV'), { written_at: 60 });
  const s = store({ tasks: [W, review('RW', 'W'), V, review('RV', 'V')], workers: [idle('b1'), idle('rv')] });
  s.script.fix = async (a) => {
    if (a.review_id === 'RW') s.rows.push({ seq: 500, run_id: RUN, task_id: 'V', step: 're_review', trigger_table: 'task', trigger_id: 'Z', trigger_seq: 1, outcome: 'exception', error: 'boom', policy_rev: 1, at: 60, finished_at: 61 }); // an exception recorded by someone else mid-pass
    return { id: `F-${a.review_id}`, seq: 900 };
  };
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.filter((x) => x.step === 'fix').map((x) => x.task_id), ['W'], 'V is halted: no fix is claimed for it');
});

test('halt: a halt that fails to be re-read before a claim leaves the pass going on the halts it has', async () => {
  const s = refutedWork();
  const list = s.core.policy.list; let n = 0;
  s.core.policy.list = async (a) => { n += 1; if (n === 2) throw err('E_STORE', 'read failed'); return list(a); }; // the 2nd read is the halt re-read before the claim
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['fix', 'done']]);
});

test('recheck: a fix routed to the work\'s builder by the pass\'s rows is reopened when the rows now name another builder, with the same trigger', async () => {
  const s = refutedWork({ workers: [idle('b1'), idle('b2'), idle('rv')] });
  const claim = s.core.policy.claim;
  s.core.policy.claim = async (a) => { const r = await claim(a); s.tasks[0] = { ...s.tasks[0], handoff: by('b2') }; return r; }; // the work was handed back again by b2: the same review version, another builder
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['fix', 'skipped']]);
  assert.match(s.row(1).error, /^E_NOT_NOW: the worker for fix on task:R changed from b1 to b2 after the claim/);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0, 'no fix was made for the old builder');
});

test('halt: a halt recorded between the halt re-read and the claim skips the step as not now, and writes nothing', async () => {
  const s = refutedWork();
  const claim = s.core.policy.claim;
  s.core.policy.claim = async (a) => { const r = await claim(a); s.rows.push({ seq: 500, run_id: RUN, task_id: 'W', step: 're_review', trigger_table: 'task', trigger_id: 'Z', trigger_seq: 1, outcome: 'exception', error: 'boom', policy_rev: 1, at: 60, finished_at: 61 }); return r; };
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['fix', 'skipped']]);
  assert.match(s.row(1).error, /^E_NOT_NOW: W was halted/);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0);
});

test('restart between claim and effect: the claim left started is finished as an exception, its effect is not repeated, and it is not claimed again', async () => {
  const R = review('R', 'W');
  const left = { seq: 1, run_id: RUN, task_id: 'W', step: 'fix', trigger_table: 'task', trigger_id: 'R', trigger_seq: R.seq, outcome: 'started' };
  const s = store({ tasks: [work('W', refuted()), R], steps: [left] });
  const out = await s.exec().tick(); // a fresh executor: it remembers nothing but the rows
  assert.deepStrictEqual(out.swept, [1]);
  assert.strictEqual(s.row(1).outcome, 'exception');
  assert.match(s.row(1).error, /interrupted/);
  assert.deepStrictEqual(s.writes(), [], 'no second claim, no fix, no assignment');
  assert.strictEqual(s.rows.length, 1);
  s.noneStarted();
});

test('a merge cut short with its process is an exception that says to integrate again; one the store owner still runs is left for a later pass', async () => {
  const claim = { seq: 1, run_id: RUN, task_id: 'W', step: 'integrate', trigger_table: 'task', trigger_id: 'R', trigger_seq: 7, outcome: 'started', effect: null, partial: 'integration:I1', in_flight: true };
  const s = store({ tasks: [work('W', { state: 'holds', review_id: 'R' })], steps: [claim] });
  const e = s.exec();
  assert.deepStrictEqual((await e.tick()).swept, []);
  assert.strictEqual(s.row(1).outcome, 'started');
  delete s.row(1).in_flight;
  assert.deepStrictEqual((await e.tick()).swept, [1]);
  assert.deepStrictEqual([s.row(1).outcome, s.row(1).row_ref], ['exception', 'integration:I1']);
  assert.match(s.row(1).error, /call integrate again$/);
  const ended = { outcome: 'skipped', error: 'E_NOT_NOW: not merged: the merge stopped at a conflict on X' };
  const j = store({ tasks: [work('W', { state: 'holds', review_id: 'R' })], steps: [{ ...claim, partial: null, in_flight: undefined, ended }] });
  await j.exec().tick();
  assert.deepStrictEqual([j.row(1).outcome, j.row(1).error], ['skipped', ended.error], 'a work its merge did not reach is free to be merged');
  // The store owner has the pid of the process that merged: the merge is its own only when its creation time is the one the row records.
  const merging = { id: 'I1', run_id: RUN, seq: 30, state: 'merging', stale: false, task_ids: ['W'], owner_pid: process.pid, owner_boot: 5, written_at: 40 };
  const sweptBy = async (created) => { const p = store({ tasks: [work('W', { state: 'holds', review_id: 'R' })], integrations: [merging], steps: [claim] }); return (await p.exec({ ownerInfo: () => ({ pid: process.pid, created }) }).tick()).swept; };
  assert.deepStrictEqual([await sweptBy(5), await sweptBy(6)], [[], [1]], 'a reused pid is never read as the merge');
});

test('a merge found red after a crash: the step is an exception when no plan step fixes it, as in the live run, else done', async () => {
  const claim = { seq: 1, run_id: RUN, task_id: 'W', step: 'integrate', trigger_table: 'task', trigger_id: 'R', trigger_seq: 7, outcome: 'started', effect: 'integration:I1', partial: null };
  const red = { id: 'I1', run_id: RUN, seq: 30, state: 'evaluated', into_branch: `belay/integrate/${RUN}`, acted_by: 'policy', head_sha: 'h2', base_sha: 'h1', passed: false, task_ids: ['W'], merged: [{ task_id: 'W', by_this_call: true }], checks: [{ argv: ['x'], task_ids: ['W'], passed: false, exit_code: 1 }], written_at: 40 };
  const { fix, ...noFix } = PLAN;
  const after = async (plan) => { const s = store({ tasks: [work('W', { state: 'holds', review_id: 'R' }, { policy: plan, integration: { state: 'merged', id: 'I1' } })], integrations: [red], steps: [{ ...claim }] }); await s.exec().tick(); return [s.row(1).outcome, s.row(1).row_ref]; };
  assert.deepStrictEqual(await after(noFix), ['exception', 'integration:I1']);
  assert.deepStrictEqual(await after(PLAN), ['done', 'integration:I1']);
});

test('the orchestrator acting first: a fix that already answers the review, or an assignment it made, ends the claim superseded naming that row', async () => {
  const a = refutedWork();
  a.script.fix = async () => ({ id: 'F9', existing: true, superseded: true });
  const o1 = await a.exec().tick();
  assert.deepStrictEqual(o1.steps.map((x) => [x.outcome, x.row_ref]), [['superseded', 'task:F9']]);
  assert.strictEqual(a.calls.filter((c) => c.m === 'task.assign').length, 0, 'it did not assign again');
  const b = refutedWork();
  b.script.assign = async () => ({ existing: true, superseded: true, new_lease: { id: 'L9' } });
  const o2 = await b.exec().tick();
  assert.deepStrictEqual(o2.steps.map((x) => [x.outcome, x.row_ref]), [['superseded', 'lease:L9']]);
  a.noneStarted(); b.noneStarted();
});

test('a step that fails is an exception that is not retried: a refusal, a dead builder, a worker not told', async () => {
  const cases = [
    ['E_FIX_ROUNDS', (s) => { s.script.fix = async () => { throw err('E_FIX_ROUNDS', 'past the cap'); }; }, /E_FIX_ROUNDS: past the cap/, null],
    ['dead builder', (s) => { s.workers[0] = { id: 'b1', state: 'dead', pid_alive: false }; }, /builder b1 is dead/, null],
    ['not told', (s) => { s.script.assign = async () => ({ delivered: { sent: false, reason: 'no channel' }, new_lease: { id: 'L1' } }); }, /not told: no channel/, 'task:F1'],
    ['assign refused', (s) => { s.script.assign = async () => { throw err('E_WORKER_NOT_LIVE', 'gone'); }; }, /E_WORKER_NOT_LIVE/, 'task:F1'],
  ];
  for (const [name, arrange, pattern, ref] of cases) {
    const s = refutedWork();
    arrange(s);
    const e = s.exec();
    const out = await e.tick();
    assert.strictEqual(out.steps[0].outcome, 'exception', name);
    assert.match(s.row(1).error, pattern, name);
    assert.strictEqual(s.row(1).row_ref, ref, name);
    if (name === 'dead builder') assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0, `${name}: no fix was made for a worker that cannot take it`);
    const n = s.writes().length;
    await e.tick();
    assert.strictEqual(s.writes().length, n, `${name}: not retried`);
    s.noneStarted();
  }
});

test('a fix for a builder busy with another task waits: skipped, no fix made, no new claim on the next pass', async () => {
  const s = refutedWork();
  s.tasks.push(task('T9', { state: 'open', lease: { id: 'L', holder: 'b1', expired: false } }));
  const e = s.exec();
  const out = await e.tick();
  assert.strictEqual(out.steps[0].outcome, 'skipped');
  assert.match(s.row(1).error, /^E_NOT_NOW: waiting for builder b1, busy with task T9, waiting since \d+;/);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0);
  const n = s.writes().length;
  await e.tick();
  assert.strictEqual(s.writes().length, n, 'not claimed again while it waits');
});

test('a fact that changed between the pass and the claim ends the claim skipped, with a reason, and writes nothing', async () => {
  const s = refutedWork();
  const get = s.core.policyAs;
  s.core.policyAs = (seq) => { const v = get(seq); return Object.freeze({ ...v, task: { ...v.task, get: async () => ({ ...s.tasks[0], review: { state: 'holds', review_id: 'R', rounds_left: 1 } }) } }); };
  const out = await s.exec().tick();
  assert.strictEqual(out.steps[0].outcome, 'skipped');
  assert.match(s.row(1).error, /no longer/);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0);
});

test('close: no claim after it, and a step still in flight sends no further call to the store', async () => {
  const s = refutedWork();
  let release; let reached;
  const held = new Promise((r) => { release = r; });
  const there = new Promise((r) => { reached = r; });
  s.script.fix = async () => { reached(); await held; return { id: 'F1' }; };
  const e = s.exec();
  const pending = e.tick();
  await there;
  await e.close(); // closeWaitMs 0: the step is cut loose
  const callsAtClose = s.calls.length;
  release();
  await pending.catch(() => {});
  assert.deepStrictEqual(s.calls.slice(callsAtClose).map((c) => c.m), [], 'nothing reached the store after the close');
  assert.strictEqual(s.row(1).outcome, 'started', 'the claim is left for the next life to finish');
  assert.strictEqual(await e.tick(), null);
});

// A round whose worker was re-tasked waits for it with no time bound (a queue), never writing a row per pass, and raises ONE exception only when that worker
// is dead, stopped or silent. No other worker takes its place, spawn plan or not.
test('a fix whose builder is busy on another task queues for it however long it takes; a dead or silent builder is one E8 naming the worker; no fresh coder', async () => {
  const mk = (plan, worker = {}) => {
    const s = store({ workers: [{ ...idle('b1'), worktree: 'C:/elsewhere/b1', ...worker }, idle('rv')], tasks: [work('W', refuted(), { policy: plan, worktree: { path: 'C:/wt/W' } }), review('R', 'W'), task('T9', { state: 'open', lease: { id: 'L', holder: 'b1', expired: false } })] });
    s.spawned = [];
    s.exec2 = () => s.exec({ spawnFor: () => async (a) => { s.spawned.push(a); return { id: a.worker_id }; } });
    return s;
  };
  const age = (s, ms) => { const r = s.row(1); r.error = r.error.replace(/waiting since \d+/, `waiting since ${Date.now() - ms}`); };
  for (const plan of [{ ...PLAN, build: { spawn: { agent_type: 'coder' } } }, PLAN]) {
    const s = mk(plan);
    const e = s.exec2();
    assert.strictEqual((await e.tick()).steps[0].outcome, 'skipped', 'first it waits');
    assert.match(s.row(1).error, /^E_NOT_NOW: waiting for builder b1, busy with task T9, waiting since \d+;/);
    age(s, 24 * 60 * 60 * 1000); // a day later: no bound
    const writes = s.writes().length;
    for (let i = 0; i < 3; i++) assert.deepStrictEqual((await e.tick()).steps, [], 'still queued, nothing claimed again');
    assert.strictEqual(s.writes().length, writes, 'no row and no write per pass');
    assert.strictEqual(s.rows.length, 1);
    assert.deepStrictEqual(s.rows.filter((r) => r.outcome === 'exception'), []);
    assert.strictEqual(s.spawned.length, 0);
    assert.strictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').length, 0);
    s.tasks.find((t) => t.id === 'T9').lease = null; // b1 frees: the queued step is taken
    assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.step, x.outcome]), [['fix', 'done']]);
  }
  for (const [what, worker, why] of [['dead', { state: 'dead', pid_alive: false }, /^builder b1 is dead/], ['stopped', { state: 'stopped', pid_alive: false, stopped_by: 'operator' }, /^builder b1 stopped by operator/]]) {
    const s = mk(PLAN, worker);
    const out = await s.exec2().tick();
    assert.deepStrictEqual(out.steps.map((x) => x.outcome), ['exception'], what);
    assert.match(s.row(1).error, why, what);
    assert.strictEqual(s.spawned.length, 0, 'no fresh coder in its place');
  }
});

// Silence is not a reason to stop queuing: the silent restart and its wake are the only voice. The step is taken once the worker is working again and free.
test('a queued fix stays queued while its worker is silent, raises no exception and leaves nothing halted, and is taken once the silence clears and the worker frees', async () => {
  const PW = require('../../src/run/policy-wakes.cjs');
  const s = store({ workers: [{ ...idle('b1'), worktree: 'C:/elsewhere/b1' }, idle('rv')], tasks: [work('W', refuted(), { worktree: { path: 'C:/wt/W' } }), review('R', 'W'), task('T9', { state: 'open', lease: { id: 'L', holder: 'b1', expired: false } })] });
  const e = s.exec();
  assert.strictEqual((await e.tick()).steps[0].outcome, 'skipped');
  Object.assign(s.workers[0], { state: 'running', pid_alive: true, silent_since: Date.now() - 400000 });
  assert.deepStrictEqual((await e.tick()).steps, [], 'silent: still queued');
  assert.deepStrictEqual(s.rows.filter((r) => r.outcome === 'exception'), []);
  assert.deepStrictEqual([...PW.haltedIds(PW.derive({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows }), s.tasks)], [], 'nothing halted');
  s.workers[0].silent_since = null; // the silent restart (or the next stream event) recovered it
  s.tasks.find((t) => t.id === 'T9').lease = null;
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.step, x.outcome]), [['fix', 'done']], 'taken after the silence cleared');
});

// A worker paused by the operator, a run pause or the orchestrator holds its work: the step waits and is taken after the resume.
test('a step queued behind a paused worker waits, says who paused it, hands the step to nobody else, and is taken after the resume; a paused worker that is then stopped is the exception', async () => {
  const PW = require('../../src/run/policy-wakes.cjs');
  const mk = () => store({ workers: [{ ...idle('b1'), worktree: 'C:/elsewhere/b1', state: 'paused', paused_by: 'operator', pid_alive: false }, idle('rv')], tasks: [work('W', refuted(), { worktree: { path: 'C:/wt/W' } }), review('R', 'W'), task('T9', { state: 'open', lease: { id: 'L', holder: 'b1', expired: false } })] });
  const s = mk();
  s.spawned = [];
  const e = s.exec({ spawnFor: () => async (a) => { s.spawned.push(a); return { id: a.worker_id }; } });
  assert.strictEqual((await e.tick()).steps[0].outcome, 'skipped');
  assert.match(s.row(1).error, /^E_NOT_NOW: waiting for builder b1, busy with task T9 \(paused by operator\), waiting since \d+;/);
  const rows = s.rows.length;
  assert.deepStrictEqual((await e.tick()).steps, [], 'queued, not claimed again');
  assert.strictEqual(s.rows.length, rows);
  assert.deepStrictEqual(s.rows.filter((r) => r.outcome === 'exception'), []);
  assert.deepStrictEqual([...PW.haltedIds(PW.derive({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows }), s.tasks)], [], 'a pause halts nothing');
  assert.strictEqual(s.spawned.length, 0);
  assert.strictEqual(s.tasks.find((t) => t.id === 'T9').lease.holder, 'b1', 'its task stays its');
  Object.assign(s.workers[0], { state: 'idle', paused_by: null, pid_alive: true }); // resumed; its task is handed back
  s.tasks.find((t) => t.id === 'T9').lease = null;
  assert.deepStrictEqual((await e.tick()).steps.map((x) => [x.step, x.outcome]), [['fix', 'done']], 'taken after the resume');
  const t = mk();
  const x = t.exec();
  await x.tick();
  Object.assign(t.workers[0], { state: 'stopped', stopped_by: 'operator' });
  const out = await x.tick();
  assert.deepStrictEqual(out.steps.map((y) => y.outcome), ['exception'], 'a pause that ends in a stop is the exception');
  assert.match(t.row(1).error, /^builder b1 stopped by operator/);
});

test('an expired lease is still held while its holder\'s process lives: the orchestrator\'s own evaluation of it is not the plan\'s, but is once the holder is gone', () => {
  const { due } = require('../../src/run/policy-exec.cjs');
  const own = (over) => task('W', { state: 'done', policy: PLAN, policy_rev: 1, handoff: by('b1'), results: { evaluated_at: 20, executable: true, passed: true, checks: [] }, ...over });
  const steps = (t) => due({ runId: RUN, tasks: [t], integrations: [], steps: [] }).filter((c) => c.step === 'review').length;
  assert.strictEqual(steps(own({ lease: null })), 1, 'evaluated after the hand-back, unleased: the plan reviews it');
  assert.strictEqual(steps(own({ lease: { id: 'L', holder: 'b1', expired: true }, holder_pid_alive: true })), 0, 'expired but its holder still edits');
  assert.strictEqual(steps(own({ lease: { id: 'L', holder: 'b1', expired: false }, holder_pid_alive: true })), 0, 'held');
  assert.strictEqual(steps(own({ lease: { id: 'L', holder: 'b1', expired: true }, holder_pid_alive: false })), 1, 'its holder is gone');
});

test('integrate retry for merged work: the unit is the work and the fixes a review holds, never a fix with no tree, an unreviewed one, one of another run, or a follow-up that carries repairs', async () => {
  const F = task('F1', { state: 'done', repairs: 'W', acted_by: 'policy', depends_on: ['W'], integration: { state: 'not_merged', into: null } });
  const G = task('G1', { state: 'done', repairs: 'W', depends_on: ['W'], integration: null }); // no belay branch: the core would refuse it
  const H = task('H1', { state: 'done', repairs: 'W', depends_on: ['W'], follows_up: { root: 'W' }, integration: { state: 'not_merged', into: null } }); // a follow-up has its own step
  const W = work('W', { state: 'holds', review_id: 'R2', rounds_left: 1 }, { integration: { state: 'merged', into: 'belay/integrate/' + RUN } });
  const J = task('J1', { state: 'done', repairs: 'W', depends_on: ['W'], integration: { state: 'not_merged', into: null } }); // a branch, done, unmerged, and no review holds it: never carried
  const K = task('K1', { state: 'done', repairs: 'W', depends_on: ['W'], run_id: 'other-run', integration: { state: 'not_merged', into: null } }); // a fix of another run
  const s = store({ tasks: [W, review('R2', 'F1', 'rv', true), F, G, H, J, K] });
  s.script.merge = async () => { F.integration = { state: 'merged', into: 'belay/integrate/' + RUN }; return { id: 'I1', state: 'merged', passed: true }; }; // the merge lands the fix
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.outcome]), [['integrate', 'done']]);
  assert.deepStrictEqual(s.calls.find((c) => c.m === 'integration.merge').args, { task_ids: ['W', 'F1'] });
  s.noneStarted();
});
