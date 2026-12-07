'use strict';
require('../helpers/tmp.cjs');
// policy-multi-review.test.cjs — a review over several tasks under a plan: every covered task merges on its own claim and the done wake follows;
// a refuted one gets a fix per covered task, each to that task's own builder, and no exception; a hold with should-fix findings gets a follow-up
// per task. The core is the scripted stand-in of policy-multi-env.cjs, with the real core's refusals for a review that judged several tasks.

const test = require('node:test');
const assert = require('node:assert');
const { due } = require('../../src/run/policy-exec.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { RUN, PLAN, task, rel, by, review, work, refuted, holds, idle, store } = require('./policy-multi-env.cjs');

const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);

test('holds: a review over A and B merges each on its own claim, and the done wake follows once both are on the branch', async () => {
  const A = work('A', holds('R'), { handoff: by('b1') });
  const B = work('B', holds('R'), { handoff: by('b2') });
  const s = store({ tasks: [A, B, review('R', ['A', 'B'], { holds: true })] });
  const e = s.exec();
  const out = await e.tick();
  assert.deepStrictEqual(pairs(out), [['integrate', 'A', 'done'], ['integrate', 'B', 'done']]);
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'integration.merge').map((c) => c.args), [{ task_ids: ['A', 'B'] }], 'one merge call for the covered tasks, each claim finished on its own');
  assert.deepStrictEqual((await e.tick()).steps, [], 'level-triggered: both triggers are taken');
  s.noneStarted();
  A.integration = { state: 'merged', passed: true }; B.integration = { state: 'merged', passed: true };
  const ints = [{ id: 'I-B', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }];
  const d = doneOf({ runId: RUN, tasks: s.tasks, integrations: ints, steps: s.rows });
  assert.ok(d && d.n === 2, `the done wake fires for both works: ${JSON.stringify(d)}`);
});

test('holds: tasks that depend on each other merge in dependency order', async () => {
  const A = work('A', holds('R'), { integration: { state: 'not_merged' } });
  const B = work('B', holds('R'), { depends_on: ['A'] });
  const s = store({ tasks: [A, B, review('R', ['A', 'B'], { holds: true })] });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['integrate', 'A', 'done']], 'B waits for A to land');
  A.integration = { state: 'merged', passed: true };
  assert.deepStrictEqual(pairs(await e.tick()), [['integrate', 'B', 'done']]);
});

test('holds: a single-task review keeps its claim on the review row (existing step logs stay valid)', async () => {
  const A = work('A', holds('R'));
  const R = review('R', 'A', { holds: true });
  const s = store({ tasks: [A, R] });
  await s.exec().tick();
  const claim = s.calls.find((c) => c.m === 'policy.claim');
  assert.deepStrictEqual(claim.args.trigger, { table: 'task', id: 'R', seq: R.seq });
});

test('refuted: a review over A and B makes a fix per task, each to that task\'s own builder, naming the task as repairs, and halts nothing', async () => {
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const B = work('B', refuted('R'), { handoff: by('b2') });
  const s = store({ tasks: [A, B, review('R', ['A', 'B'])] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(pairs(out), [['fix', 'A', 'done'], ['fix', 'B', 'done']], JSON.stringify(s.exceptions()));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').map((c) => c.args), [{ review_id: 'R', repairs: 'A' }, { review_id: 'R', repairs: 'B' }]);
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'F-A', worker_id: 'b1' }, { task_id: 'F-B', worker_id: 'b2' }], 'each fix goes to the builder of its own task');
  assert.deepStrictEqual(s.exceptions(), []);
  s.noneStarted();
});

test('refuted: each work is judged through the member of the review that roots to it', async () => {
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const B = work('B', refuted('R'), { handoff: by('b1') });
  const FB = task('FB', { state: 'done', repairs: 'B', depends_on: ['B'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  const s = store({ tasks: [A, B, FB, review('R', ['A', 'FB'])] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').map((c) => c.args), [{ review_id: 'R', repairs: 'A' }, { review_id: 'R', repairs: 'FB' }], 'B is fixed through FB, the member that judged it');
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'F-A', worker_id: 'b1' }, { task_id: 'F-FB', worker_id: 'b2' }], 'and goes to the one who built what was judged: FB\'s builder');
  assert.deepStrictEqual(s.exceptions(), []);
  assert.deepStrictEqual(pairs(out).map((x) => x[0]), ['fix', 'fix']);
});

test('follow_up: a hold with should-fix findings over A and B makes a follow-up per task, and one task\'s follow-up answers only its own', async () => {
  const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
  const plan = { ...PLAN, follow_up: 'plan' };
  const A = work('A', holds('R', { follow_ups_left: 1 }), { policy: plan, integration: { state: 'merged' } });
  const B = work('B', holds('R', { follow_ups_left: 1 }), { policy: plan, integration: { state: 'merged' } });
  const s = store({ tasks: [A, B, review('R', ['A', 'B'], { holds: true, findings: SHOULD })] });
  const out = await s.exec().tick();
  assert.deepStrictEqual(pairs(out), [['follow_up', 'A', 'done'], ['follow_up', 'B', 'done']], JSON.stringify(s.exceptions()));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview').map((c) => c.args), [{ review_id: 'R', follow_up: true, same_tree: true, repairs: 'A' }, { review_id: 'R', follow_up: true, same_tree: true, repairs: 'B' }]);
  const U = task('U-A', { follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'A', root: 'A' } });
  const later = due({ runId: RUN, tasks: [...s.tasks, U], integrations: [], steps: [] }).filter((c) => c.step === 'follow_up').map((c) => c.task_id);
  assert.deepStrictEqual(later, ['B'], 'a follow-up of A answers A\'s findings only');
});

// Rounds that land on one worker queue behind it: no time bound, no row per pass, no exception and no halt while it works.
const aged = (s) => { for (const r of s.rows.filter((x) => x.outcome === 'skipped')) r.error = r.error.replace(/\(since \d+\)/, `(since ${Date.now() - 3 * 24 * 3600 * 1000})`); };
const fixLease = (s) => (a) => { // the real core: the fix is leased to its worker, who is busy until it hands back
  s.tasks.push(task(a.task_id, { state: 'assigned', repairs: a.task_id.slice(2), depends_on: [a.task_id.slice(2)], lease: { id: `L-${a.task_id}`, holder: a.worker_id }, acted_by: 'policy' }));
  return { delivered: { sent: true }, new_lease: { id: `L-${a.task_id}` } };
};

test('refuted over two tasks one builder built: its second fix queues behind the first however long that takes, then is taken (no exception, no halt)', async () => {
  const PW = require('../../src/run/policy-wakes.cjs');
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const B = work('B', refuted('R'), { handoff: by('b1') });
  const s = store({ tasks: [A, B, review('R', ['A', 'B'])] });
  s.script.assign = fixLease(s);
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['fix', 'A', 'done'], ['fix', 'B', 'skipped']]);
  assert.match(s.rows[1].error, /^E_NOT_NOW: waiting for builder b1, busy with task F-A/);
  aged(s);
  const rows = s.rows.length;
  for (let i = 0; i < 3; i++) assert.deepStrictEqual((await e.tick()).steps, [], 'queued: nothing claimed again');
  assert.strictEqual(s.rows.length, rows, 'no row per pass');
  assert.deepStrictEqual(s.exceptions(), []);
  assert.deepStrictEqual([...PW.haltedIds(PW.derive({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows }), s.tasks)], [], 'nothing is halted');
  s.tasks.find((t) => t.id === 'F-A').state = 'done'; // b1 hands the first fix back
  assert.deepStrictEqual(pairs(await e.tick()), [['fix', 'B', 'done']]);
  assert.strictEqual(s.rows.length, rows, 'the same claim row, reopened');
});

test('re-reviews of several fixes queue behind the one refuter, whose text says which task of the review it is for', async () => {
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const B = work('B', refuted('R'), { handoff: by('b2') });
  const R = review('R', ['A', 'B']);
  const FA = task('FA', { state: 'done', repairs: 'A', depends_on: ['A'], answers: ['R'], handoff: by('b1'), results: rel(), acted_by: 'policy' });
  const FB = task('FB', { state: 'done', repairs: 'B', depends_on: ['B'], answers: ['R'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  const RRA = task('RRA', { state: 'assigned', depends_on: ['FA'], acceptance: { verdict: true }, lease: { id: 'L-RRA', holder: 'rv' }, acted_by: 'policy' });
  const fixStep = (seq, t, f) => ({ seq, run_id: RUN, task_id: t, step: 'fix', trigger_table: 'task', trigger_id: t, trigger_seq: R.seq, outcome: 'done', row_ref: `task:${f}` });
  const steps = [fixStep(1, 'A', 'FA'), fixStep(2, 'B', 'FB'), { seq: 3, run_id: RUN, task_id: 'A', step: 're_review', trigger_table: 'task', trigger_id: 'FA', trigger_seq: FA.seq, outcome: 'done', row_ref: 'task:RRA' }];
  const s = store({ tasks: [A, B, R, FA, FB, RRA], steps });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['re_review', 'B', 'skipped']]);
  aged(s);
  assert.deepStrictEqual((await e.tick()).steps, [], 'queued behind rv, however long');
  assert.deepStrictEqual(s.exceptions(), []);
  RRA.state = 'done';
  assert.deepStrictEqual(pairs(await e.tick()), [['re_review', 'B', 'done']]);
  const made = s.calls.find((c) => c.m === 'task.create');
  assert.match(made.args.spec, /That review judged 2 tasks \(A, B\); this fix is for B only/);
});

test('a queued round whose worker dies or is stopped is the exception, naming the worker; a silent one stays queued', async () => {
  for (const [what, change, why] of [['dead', { state: 'dead', pid_alive: false }, /^builder b1 is dead/], ['stopped', { state: 'stopped', pid_alive: false, stopped_by: 'operator' }, /^builder b1 stopped by operator/]]) {
    const A = work('A', refuted('R'), { handoff: by('b1') });
    const B = work('B', refuted('R'), { handoff: by('b1') });
    const s = store({ tasks: [A, B, review('R', ['A', 'B'])] });
    s.script.assign = fixLease(s);
    const e = s.exec();
    assert.deepStrictEqual(pairs(await e.tick()), [['fix', 'A', 'done'], ['fix', 'B', 'skipped']], what);
    Object.assign(s.workers.find((w) => w.id === 'b1'), change);
    const out = await e.tick();
    assert.deepStrictEqual(pairs(out), [['fix', 'B', 'exception']], what);
    assert.match(s.row(2).error, why, what);
  }
});

test('done wake: a covered task the orchestrator cancelled needs no verdict, so the review over it is settled and the run is done', () => {
  const A = work('A', holds('RRA'), { integration: { state: 'merged', passed: true } });
  const B = work('B', refuted('R'), { state: 'cancelled' });
  const FA = task('FA', { state: 'done', repairs: 'A', depends_on: ['A'], answers: ['R'], handoff: by('b1'), results: rel(), acted_by: 'policy', review: holds('RRA'), integration: { state: 'merged', passed: true } });
  const ints = [{ id: 'I1', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }];
  const d = doneOf({ runId: RUN, tasks: [A, B, review('R', ['A', 'B']), FA, review('RRA', 'FA', { holds: true })], integrations: ints, steps: [] });
  assert.ok(d && d.n === 1, JSON.stringify(d));
});

test('done wake: a follow-up of A does not hide B\'s should-fix findings from the note', () => {
  const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'b leaks a handle', file: 'b/leak.cjs' }];
  const plan = { ...PLAN, follow_up: 'plan' };
  const A = work('A', holds('R', { follow_ups_left: 0 }), { policy: plan, integration: { state: 'merged', passed: true }, files_owned: ['a'] });
  const B = work('B', holds('R', { follow_ups_left: 0 }), { policy: plan, integration: { state: 'merged', passed: true }, files_owned: ['b'] });
  const UA = task('U-A', { state: 'done', acted_by: 'policy', policy_made: true, depends_on: ['A'], follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'A', root: 'A' }, results: rel(), handoff: by('b3'), review: holds('RU'), integration: { state: 'merged', passed: true } });
  const ints = [{ id: 'I1', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }];
  const d = doneOf({ runId: RUN, tasks: [A, B, review('R', ['A', 'B'], { holds: true, findings: SHOULD }), UA, review('RU', 'U-A', { holds: true })], integrations: ints, steps: [] });
  assert.deepStrictEqual(d.should_fix_left, ['B']);
});

test('follow_up: a work with no should-fix finding that concerns it gets no follow-up', () => {
  const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'a leaks', file: 'a/leak.cjs' }];
  const plan = { ...PLAN, follow_up: 'plan' };
  const A = work('A', holds('R', { follow_ups_left: 1 }), { policy: plan, integration: { state: 'merged' }, files_owned: ['a'] });
  const B = work('B', holds('R', { follow_ups_left: 1 }), { policy: plan, integration: { state: 'merged' }, files_owned: ['b'] });
  const c = due({ runId: RUN, tasks: [A, B, review('R', ['A', 'B'], { holds: true, findings: SHOULD })], integrations: [], steps: [] }).filter((x) => x.step === 'follow_up').map((x) => x.task_id);
  assert.deepStrictEqual(c, ['A']);
});

test('E1 wake for a review over several tasks names the review, since its trigger is the work at the review\'s seq', () => {
  const PW = require('../../src/run/policy-wakes.cjs');
  const plan = { review: { worker: 'rv' }, integrate: 'on_hold' };
  const A = work('A', refuted('R'), { policy: plan });
  const B = work('B', refuted('R'), { policy: plan });
  const texts = PW.derive({ runId: RUN, tasks: [A, B, review('R', ['A', 'B'])], integrations: [], steps: [] }).map((e) => PW.textOf(e));
  assert.strictEqual(texts.length, 2);
  for (const t of texts) assert.match(t, /The plan has no fix step for this\. Review R judged several tasks\./);
  const one = PW.derive({ runId: RUN, tasks: [work('A', refuted('R'), { policy: plan }), review('R', 'A')], integrations: [], steps: [] }).map((e) => PW.textOf(e));
  assert.ok(!/judged several/.test(one[0]), 'a review of one task reads as before');
});

test('a review over a work and its fix is fixed from the newest member, the fix', () => {
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const FA = task('FA', { state: 'done', repairs: 'A', depends_on: ['A'], answers: ['R0'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  const got = due({ runId: RUN, tasks: [A, FA, review('R', ['A', 'FA'])], integrations: [], steps: [] }).filter((c) => c.step === 'fix').map((c) => [c.task_id, c.judged, c.worker]);
  assert.deepStrictEqual(got, [['A', 'FA', 'b2']]);
});

test('E7: a hold over A and B wakes only for the work its should-fix finding concerns, so the other is not halted and merges', () => {
  const PW = require('../../src/run/policy-wakes.cjs');
  const plan = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' }; // no follow_up step: E7 is a wake
  const SHOULD = [{ severity: 'should-fix', file: 'src/a/x.cjs', note: 'A only' }];
  const A = work('A', holds('R'), { policy: plan, files_owned: ['src/a/'] });
  const B = work('B', holds('R'), { policy: plan, files_owned: ['src/b/'] });
  const tasks = [A, B, review('R', ['A', 'B'], { holds: true, findings: SHOULD })];
  const ex = PW.derive({ runId: RUN, tasks, integrations: [], steps: [] });
  assert.deepStrictEqual(ex.filter((e) => e.exception === 'E7').map((e) => e.task_id), ['A']);
  assert.deepStrictEqual([...PW.haltedIds(ex, tasks)], ['A'], 'B is not halted');
  const halted = PW.haltedIds(ex, tasks);
  assert.ok(due({ runId: RUN, tasks, integrations: [], steps: [] }).some((c) => c.step === 'integrate' && c.task_id === 'B') && !halted.has('B'), 'and B merges');
});

test('the re-review text gives the re-reviewer exactly what the fix was given', async () => {
  const FS = require('../../src/core/finding-scope.cjs');
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const B = work('B', refuted('R'), { handoff: by('b2') });
  const R = review('R', ['A', 'B']);
  const FA = task('FA', { state: 'done', repairs: 'A', depends_on: ['A'], answers: ['R'], handoff: by('b1'), results: rel(), acted_by: 'policy' });
  const s = store({ tasks: [A, B, R, FA], steps: [{ seq: 1, run_id: RUN, task_id: 'A', step: 'fix', trigger_table: 'task', trigger_id: 'A', trigger_seq: R.seq, outcome: 'done', row_ref: 'task:FA' }] });
  await s.exec().tick();
  const made = s.calls.find((c) => c.m === 'task.create');
  assert.ok(made.args.spec.includes(FS.CONCERN), made.args.spec);
});

test('the member that judged a work is the newest by how it was made: a later row written on the work does not make it look newer than its fix', () => {
  const A = work('A', refuted('R'), { handoff: by('b1') });
  const FA = task('FA', { state: 'done', repairs: 'A', depends_on: ['A'], answers: ['R0'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  A.seq = FA.seq + 500; // an amend, a worktree record or a re-home wrote A again after the fix was made
  const got = due({ runId: RUN, tasks: [A, FA, review('R', ['A', 'FA'])], integrations: [], steps: [] }).filter((c) => c.step === 'fix').map((c) => [c.task_id, c.judged, c.worker]);
  assert.deepStrictEqual(got, [['A', 'FA', 'b2']]);
  const FA2 = task('FA2', { state: 'done', repairs: 'A', depends_on: ['FA'], answers: ['R1'], handoff: by('b3'), results: rel(), acted_by: 'policy' });
  FA.seq = FA2.seq + 500; // and the first fix written again after the second was made
  const got2 = due({ runId: RUN, tasks: [A, FA, FA2, review('R', ['A', 'FA', 'FA2'])], integrations: [], steps: [] }).filter((c) => c.step === 'fix').map((c) => c.judged);
  assert.deepStrictEqual(got2, ['FA2'], 'a fix of a fix is newer than the fix it was made from');
});

// ---- a queue is named only while its step could still be taken, and is found in a long log ----

const PLANB = { build: { worker: 'b1' } };
const waitingBuild = () => {
  const W = task('W', { state: 'open', policy: PLANB, policy_rev: 1 });
  const s = store({ tasks: [W], workers: [{ id: 'b1', state: 'paused', paused_by: 'operator:1', substrate: 'claude-code', pid_alive: false }, idle('rv')] });
  return { W, s };
};
const old = (s, min) => { for (const r of s.rows) r.error = r.error.replace(/waiting since \d+/, `waiting since ${Date.now() - min * 60000}`); };

test('a queue is named while its step is due, and the notice and the count are gone once the waiting task is cancelled, its plan loses the step, or the step is taken', async () => {
  const QN = require('../../src/run/queue-notice.cjs');
  const { W, s } = waitingBuild();
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['build', 'W', 'skipped']]);
  old(s, 31);
  const stillFor = () => QN.stillDue(due({ runId: RUN, tasks: s.tasks, integrations: [], steps: s.rows }));
  const now = Date.now();
  assert.strictEqual(QN.queued(s.rows, now, undefined, stillFor()).length, 1, 'due: named');
  assert.strictEqual(QN.behind(s.rows, 'b1', stillFor()), 1);
  W.state = 'cancelled';
  await e.tick();
  assert.strictEqual(s.rows[0].outcome, 'skipped', 'the wait row itself stays');
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'cancelled: not named');
  assert.strictEqual(QN.behind(s.rows, 'b1', stillFor()), 0);
  W.state = 'open'; W.policy = { review: { worker: 'rv' } }; // amended: the plan no longer has a build step
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'amended: not named');
  W.policy = PLANB;
  assert.strictEqual(QN.queued(s.rows, now, undefined, stillFor()).length, 1, 'due again: named again');
  Object.assign(s.workers[0], { state: 'idle', pid_alive: true, paused_by: null });
  assert.deepStrictEqual(pairs(await e.tick()), [['build', 'W', 'done']]);
  assert.deepStrictEqual(QN.queued(s.rows, now, undefined, stillFor()), [], 'taken: gone');
});

test('belay notices reads the whole step log: a queue whose wait row is far older than the newest 500 rows is still named, and a cancelled task clears it', async () => {
  const { queueFor } = require('../../src/cli/cmd-notices.cjs');
  const { W, s } = waitingBuild();
  await s.exec().tick();
  old(s, 45);
  const wait = s.rows[0];
  const filler = Array.from({ length: 2600 }, (_, i) => ({ seq: i + 2, run_id: RUN, task_id: `f${i}`, step: 'build', trigger_table: 'task', trigger_id: `f${i}`, trigger_seq: 0, outcome: 'done', row_ref: 'task:x' }));
  const rows = [wait, ...filler];
  const core = {
    policy: { list: async (a) => ({ rows: a.seqs ? rows.filter((r) => a.seqs.includes(r.seq)) : rows.filter((r) => r.seq > (a.since_seq || 0)).slice(0, a.limit || 500) }) },
    integration: { list: async () => ({ integrations: [] }) },
  };
  const run = { id: RUN, ended_at: null, paused_at: null };
  const ev = await queueFor(core, run, s.tasks);
  assert.deepStrictEqual(ev.map((x) => [x.kind, x.worker_id, x.steps]), [['step_queued', 'b1', 1]], 'found at seq 1 of 2,601 rows');
  W.state = 'cancelled';
  assert.deepStrictEqual(await queueFor(core, run, s.tasks), [], 'cancelled: gone');
  W.state = 'open';
  assert.deepStrictEqual(await queueFor(core, { ...run, ended_at: 1 }, s.tasks), [], 'an ended run: gone');
});

// ---- retire never stops a worker a pause holds ----

test('retire skips a paused worker (the orchestrator\'s own pause included) and stops it after the resume', async () => {
  const stops = [];
  const W = work('W', null, { handoff: by('b1'), policy: { review: { spawn: { agent_type: 'reviewer' } }, integrate: 'on_hold' }, worktree: { path: 'C:/wt/W' }, results: rel() });
  const s = store({ tasks: [W], workers: [idle('b1')] });
  s.script.create = (a) => { const t = task('RR1', { state: 'open', depends_on: [a.depends_on[0]], acceptance: { verdict: true }, policy_made: true }); s.tasks.push(t); return { id: 'RR1', seq: t.seq }; };
  const x = s.exec({ stopWorker: async (id) => { stops.push(id); }, spawnFor: () => async (a) => { const t = s.tasks.find((y) => y.id === 'RR1'); t.lease = { id: 'L9', holder: a.worker_id, expired: false }; t.state = 'assigned'; s.workers.push({ id: a.worker_id, state: 'idle', substrate: 'claude-code', pid_alive: true }); return { id: a.worker_id }; } });
  const first = await x.tick();
  assert.deepStrictEqual(first.steps.map((y) => [y.step, y.outcome]), [['review', 'done']], JSON.stringify(first.steps));
  const rev = s.workers.find((w) => w.id !== 'b1' && w.id !== 'rv');
  // The review is done and the work is on the branch; the reviewer holds nothing now. The orchestrator pauses it.
  s.tasks.find((y) => y.id === 'RR1').lease = null; s.tasks.find((y) => y.id === 'RR1').state = 'done';
  W.integration = { state: 'merged', passed: true };
  Object.assign(rev, { state: 'paused', paused_by: 'orchestrator:7', pid_alive: false });
  await x.tick();
  assert.deepStrictEqual(stops, [], 'a paused worker is not stopped (a queued round would revive it and lift the pause)');
  Object.assign(rev, { state: 'idle', paused_by: null, pid_alive: true });
  await x.tick();
  assert.deepStrictEqual(stops, [rev.id], 'resumed: retired as before, once');
  await x.tick();
  assert.deepStrictEqual(stops, [rev.id]);
});

test('retire: a worker.list that fails when the reviewer is about to be stopped stops nobody this pass, keeps the pass steps, and retries on the next pass', async () => {
  const stops = [], logs = [];
  const W = work('W', null, { handoff: by('b1'), policy: { review: { spawn: { agent_type: 'reviewer' } }, integrate: 'on_hold' }, worktree: { path: 'C:/wt/W' }, results: rel() });
  const s = store({ tasks: [W], workers: [idle('b1')] });
  s.script.create = (a) => { const t = task('RR1', { state: 'open', depends_on: [a.depends_on[0]], acceptance: { verdict: true }, policy_made: true }); s.tasks.push(t); return { id: 'RR1', seq: t.seq }; };
  const x = s.exec({ log: (m) => logs.push(m), stopWorker: async (id) => { stops.push(id); }, spawnFor: () => async (a) => { const t = s.tasks.find((y) => y.id === 'RR1'); t.lease = { id: 'L9', holder: a.worker_id, expired: false }; t.state = 'assigned'; s.workers.push({ id: a.worker_id, state: 'idle', substrate: 'claude-code', pid_alive: true }); return { id: a.worker_id }; } });
  await x.tick();
  const rr = s.tasks.find((y) => y.id === 'RR1'); rr.lease = null; rr.state = 'done';
  W.integration = { state: 'merged', passed: true };
  const list = s.core.worker.list;
  s.core.worker.list = async () => { throw new Error('store busy'); };
  const out = await x.tick(); // does not throw out of the pass
  assert.ok(out && Array.isArray(out.steps), 'the pass returned its result');
  assert.deepStrictEqual(stops, [], 'a failed read means do not stop it now');
  assert.ok(logs.some((l) => /policy retire .*store busy/.test(l)), 'logged as the other retire failures are');
  s.core.worker.list = list;
  await x.tick();
  assert.strictEqual(stops.length, 1, 'retried on the next pass, once');
});
