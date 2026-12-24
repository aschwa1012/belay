'use strict';
require('../helpers/tmp.cjs');
// stall-wake-steps.test.cjs - the stalled wake under plan-first, against the real policy-exec.cjs due().
// - due() lists a build for an open, ready planned task until a build claim for it is in the steps it is given. A task a build step took whose
//   builder then died is open again, and belay neither halts nor respawns it: it is the orchestrator's, so the stalled wake names it.
// - A task whose dependency is done but still to be merged by its plan (an integrate due) is not free: due() lists no build for it until the
//   merge, so the wake does not call it "no policy step due".

const test = require('node:test');
const assert = require('node:assert');

const { due } = require('../../src/run/policy-exec.cjs');
const { createStallWatcher, untaken } = require('../../src/run/stall-wake.cjs');
const RM = require('../../src/run/stall-remind.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const RUN = 'r1';
const PLAN = { build: { spawn: { worker_id: 'coder' } }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
const task = (o) => ({ seq: 1, run_id: RUN, state: 'open', policy: PLAN, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: 1, ...o });
const evaluated = (by, at = 10) => ({ handoff: { by, at }, results: { trigger: 'release', evaluated_at: at + 10, executable: true, passed: true, checks: [{ kind: 'command', argv: ['npm', 'test'], passed: true, exit_code: 0 }] } });
const verdict = (by) => ({ policy: null, acceptance: { verdict: true }, handoff: { by, at: 30 }, results: { trigger: 'release', evaluated_at: 40, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] } });
const handBack = (wid, ids) => ({ absorbed: [{ worker_id: wid, task_ids: ids }], pending: new Map() });

// t-done: built, reviewed (holds) and merged. t-orphan: a build step took it, its builder died and the lease went back. t-queued: not yet built.
const orphanTasks = () => [
  task({ id: 't-done', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'r-done' }, integration: { state: 'merged' } }),
  task({ id: 'r-done', state: 'done', seq: 6, depends_on: ['t-done'], ...verdict('rv') }),
  task({ id: 't-orphan', seq: 7 }),
  task({ id: 't-queued', seq: 8 }),
];
const buildTook = { seq: 3, run_id: RUN, step: 'build', task_id: 't-orphan', outcome: 'done', trigger_table: 'task', trigger_id: 't-orphan', trigger_seq: 2, finished_at: 900 };

test('plan-first: a task a build step took, whose builder died, is named by the stalled wake; one the plan still carries is not', () => {
  const snap = { runId: RUN, tasks: orphanTasks(), integrations: [], steps: [buildTook] };
  assert.deepStrictEqual(due(snap).filter((c) => c.step === 'build').map((c) => c.task_id), ['t-queued'], 'the real due(): the taken build is not listed again');
  assert.deepStrictEqual(untaken(snap), ['t-orphan']);
  const [ev] = createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['r-done']), snap);
  assert.ok(ev, 'a wake after the hand-back');
  assert.deepStrictEqual(ev.task_ids, ['t-orphan']);
  assert.match(ev.text, /no policy step due: t-orphan\.$/);
});

test('plan-first: with no build taken, every open ready planned task is carried by the plan, and no wake is sent', () => {
  const snap = { runId: RUN, tasks: orphanTasks(), integrations: [], steps: [] };
  assert.deepStrictEqual(untaken(snap), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['r-done']), snap), []);
});

// t-dep is done and its review holds, so the plan's integrate of it is due; t-next depends on it and is built only once it is merged.
const mergeTasks = () => [
  task({ id: 't-dep', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'r-dep' } }),
  task({ id: 'r-dep', state: 'done', seq: 6, depends_on: ['t-dep'], ...verdict('rv') }),
  task({ id: 't-next', seq: 7, depends_on: ['t-dep'] }),
];

test('plan-first: a task whose dependency the plan has still to merge is not named as free while the integrate is due or in flight', () => {
  const snap = { runId: RUN, tasks: mergeTasks(), integrations: [], steps: [] };
  assert.deepStrictEqual(due(snap).map((c) => [c.step, c.task_id]), [['integrate', 't-dep']], 'the real due(): the integrate is due, no build of t-next yet');
  assert.deepStrictEqual(untaken(snap), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['r-dep']), snap), [], 'no wake: the plan carries the chain');
  const inFlight = { ...snap, steps: [{ seq: 9, run_id: RUN, step: 'integrate', task_id: 't-dep', outcome: 'started', claimant_pid: 1 }] };
  assert.deepStrictEqual(untaken(inFlight), [], 'the integrate claim started: still not free');
});

test('plan-first: once merged, the dependent is the build\'s; a done dependency no step will merge leaves its dependent free', () => {
  const merged = mergeTasks(); merged[0].integration = { state: 'merged' };
  const snap = { runId: RUN, tasks: merged, integrations: [], steps: [] };
  assert.deepStrictEqual(due(snap).map((c) => [c.step, c.task_id]), [['build', 't-next']]);
  assert.deepStrictEqual(untaken(snap), [], 'the build carries it');
  // A plan with no build or review: nothing of the plan is pending on t-dep, so the orchestrator's t-next is free once t-dep is done.
  const bare = { fix: 'builder', integrate: 'on_hold' };
  const tasks = [task({ id: 't-dep', state: 'done', policy: bare, ...evaluated('coder-a') }), task({ id: 't-next', policy: bare, depends_on: ['t-dep'] })];
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), ['t-next']);
});

// t-a is done and the plan is still carrying it to its merge, with no step due or in flight on it: its review was handed over (the review step
// has ended) and is being done, or its last allowed fix round is in progress. t-b depends on it and must not be called free.
test('plan-first: a dependency under review is carried by the plan: its dependent is not named', () => {
  const reviewing = [
    task({ id: 't-a', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'pending', review_id: 'r-a' } }),
    task({ id: 'r-a', state: 'assigned', seq: 6, policy: null, depends_on: ['t-a'], acceptance: { verdict: true }, lease: { id: 'l1', holder: 'rv' } }),
    task({ id: 't-b', seq: 7, depends_on: ['t-a'] }),
  ];
  const snap = { runId: RUN, tasks: reviewing, integrations: [], steps: [] };
  assert.deepStrictEqual(due(snap), [], 'the real due(): no step is due or in flight while the review is done');
  assert.deepStrictEqual(untaken(snap), [], 'under review: t-b waits on the plan');
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('coder-c', ['t-c']), snap), []);
});

test('plan-first: a dependency in a fix round is carried by the plan: its dependent is not named until nothing is left on it', () => {
  const fixing = [
    task({ id: 't-a', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'refuted', review_id: 'r-a', fix_rounds_used: 1, max_fix_rounds: 1 } }),
    task({ id: 'r-a', state: 'released', seq: 6, depends_on: ['t-a'], ...verdict('rv'), results: { trigger: 'release', evaluated_at: 40, executable: true, passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] } }), // a refuted review ends released
    task({ id: 'f-a', state: 'assigned', seq: 8, repairs: 't-a', policy: null, lease: { id: 'l2', holder: 'coder-a' } }),
    task({ id: 't-b', seq: 7, depends_on: ['t-a'] }),
  ];
  const fsnap = { runId: RUN, tasks: fixing, integrations: [], steps: [] };
  assert.deepStrictEqual(due(fsnap), [], 'the real due(): the last fix round is being built, nothing due');
  assert.deepStrictEqual(untaken(fsnap), [], 'in a fix round: t-b waits on the plan');
  // The fix lands and nothing of the plan is left on t-a (its integrate is on_hold for a review that is not coming): t-b is the orchestrator's.
  fixing[2].state = 'done'; fixing[0].review = { state: 'refuted', review_id: 'r-a', fix_rounds_used: 1, max_fix_rounds: 1 };
  const after = { runId: RUN, tasks: fixing.map((t) => ({ ...t, policy: t.id === 't-a' || t.id === 't-b' ? { fix: 'builder', integrate: 'on_hold' } : t.policy })), integrations: [], steps: [] };
  assert.deepStrictEqual(untaken(after), ['t-b'], 'the fix done and the refuted review released, no step due: only the orchestrator can move t-b');
});

// An escalation halts a planned task and its fixes (HALTING); its wake has gone, so the stalled wake leaves them out. An unplanned escalation
// halts nothing and wakes on its own (release-eval.cjs); its task is handed back, not open, so it is never named either.
test('plan-first: an escalated planned task and its open fix are left out; an unplanned escalated task is not named', () => {
  const esc = (by) => ({ handoff: { by, at: 10, result: { escalate: { kind: 'blocked', reason: 'the spec contradicts itself' } } } });
  const tasks = [
    task({ id: 't-esc', state: 'released', seq: 5, ...esc('coder-a') }),
    task({ id: 'f-esc', seq: 6, repairs: 't-esc', policy: null }),
    task({ id: 'u-esc', state: 'released', seq: 7, policy: null, ...esc('coder-u') }),
    task({ id: 't-free', seq: 8, policy: { fix: 'builder' } }),
  ];
  const snap = { runId: RUN, tasks, integrations: [], steps: [] };
  const PW = require('../../src/run/policy-wakes.cjs');
  assert.ok(PW.derive(snap).some((e) => e.exception === 'escalation' && e.task_id === 't-esc'), 'the planned escalation is derived, and halts');
  assert.ok(PW.unplannedEscalation(tasks[2]), 'the unplanned one wakes on its own');
  assert.deepStrictEqual(untaken(snap), ['t-free']);
});

test('plan-first: a done dependency whose integrate waits behind another integration merging is carried, so its dependent is not named', () => {
  const tasks = mergeTasks();
  const snap = { runId: RUN, tasks, integrations: [{ run_id: RUN, state: 'merging', task_id: 't-other' }], steps: [] };
  assert.deepStrictEqual(due(snap).filter((c) => c.step === 'integrate'), [], 'due() withholds the integrate while another merges');
  assert.deepStrictEqual(untaken(snap), [], 'the plan still carries t-dep to its merge: t-next is not free');
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['r-dep']), snap), []);
});

// A released review the reviewer handed back, whose evaluation has not landed: the plan is still about to act on t-dep (fix or merge).
test('plan-first: a released review whose evaluation has not landed carries its work, so its dependent is not named', () => {
  const tasks = [
    task({ id: 't-dep', state: 'done', seq: 5, ...evaluated('coder-a') }),
    task({ id: 'r-dep', state: 'released', seq: 6, depends_on: ['t-dep'], policy: null, acceptance: { verdict: true }, handoff: { by: 'rv', at: 50 }, results: null }),
    task({ id: 't-next', seq: 7, depends_on: ['t-dep'] }),
  ];
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), [], 'evaluation pending: carried');
  tasks[1].results = { trigger: 'release', evaluated_at: 60, executable: true, passed: true, checks: [] };
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), ['t-next'], 'evaluated: settled again (the old rule)');
});

test('plan-first: the review a started step has just written, and not yet assigned, is not named; only planned tasks are', () => {
  const tasks = [
    task({ id: 't-fix', state: 'done', seq: 5, ...evaluated('coder-a') }),
    task({ id: 'r-new', seq: 8, depends_on: ['t-fix'], policy: null, acceptance: { verdict: true } }),
    task({ id: 't-hand', seq: 9, policy: null }),
  ];
  const started = [{ seq: 4, run_id: RUN, step: 're_review', task_id: 't-fix', outcome: 'started', claimant_pid: 1 }];
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: started }), [], 'the step owns r-new; t-hand is the orchestrator\'s own (policy null)');
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), [], 'a policy-null review and a policy-null task are never named');
});

test('plan-first: a done dependency waiting behind a merge in flight is carried, as in the p1 pilot', () => {
  const tasks = [
    task({ id: 't-a', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'r-a' } }),
    task({ id: 'r-a', state: 'done', seq: 6, depends_on: ['t-a'], ...verdict('rv') }),
    task({ id: 't-b', seq: 7, depends_on: ['t-a'] }),
  ];
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [{ run_id: RUN, state: 'merging' }], steps: [] }), []);
});

test('the carried predicate is one module: the stall wake uses it, and a genuinely stuck planned task is still named', () => {
  assert.strictEqual(untaken, require('../../src/run/policy-carried.cjs').untaken, 'stall-wake exports the shared predicate');
  // Its build was claimed and finished, the builder is gone, nothing is due, nothing is in flight, nothing blocks it: the safety net names it.
  const tasks = [task({ id: 't-stuck', seq: 3 })];
  const steps = [{ seq: 1, run_id: RUN, step: 'build', task_id: 't-stuck', outcome: 'done', trigger_table: 'task', trigger_id: 't-stuck', trigger_seq: 3, finished_at: 5 }];
  assert.deepStrictEqual(due({ runId: RUN, tasks, integrations: [], steps }), []);
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps }), ['t-stuck']);
});

test('plan-first: a stale merging row is no merge in flight, so the plan integrates and carries what waits behind it', () => {
  const snap = { runId: RUN, tasks: mergeTasks(), integrations: [{ run_id: RUN, state: 'merging', stale: true }], steps: [] };
  assert.deepStrictEqual(untaken(snap), [], 'a dead merge no longer holds the integrate: it is due, and carries what waits behind it (the core closes the row abandoned when the step merges)');
});

test('plan-first: a review whose reviewer stood down never gets an evaluation, so it carries nothing and the work behind it is named', () => {
  const tasks = [
    task({ id: 't-dep', state: 'done', seq: 5, ...evaluated('coder-a') }),
    task({ id: 'r-dep', state: 'released', seq: 6, depends_on: ['t-dep'], policy: null, acceptance: { verdict: true }, handoff: { result: null, by: 'rv', at: 50, stood_down: 'cannot review' }, results: null }),
    task({ id: 't-next', seq: 7, depends_on: ['t-dep'] }),
  ];
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), ['t-next'], 'stood down: the safety net names it');
  delete tasks[1].handoff.stood_down;
  assert.deepStrictEqual(untaken({ runId: RUN, tasks, integrations: [], steps: [] }), [], 'a real hand-back awaiting its evaluation carries it');
});

test('plan-first: the orchestrator\'s own ready policy:null task is not named after an absorbed hand-back, and is named by the idle close', async () => {
  const tasks = [
    task({ id: 't-done', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'r-done' }, integration: { state: 'merged' } }),
    task({ id: 'r-done', state: 'done', seq: 6, depends_on: ['t-done'], ...verdict('rv') }),
    task({ id: 't-mine', seq: 7, policy: null }),
  ];
  const snap = { runId: RUN, tasks, integrations: [], steps: [] };
  const w = createStallWatcher({ core: { task: { list: async () => ({ tasks }) } }, runId: RUN, planned: () => true });
  assert.deepStrictEqual(w.poll(handBack('rv', ['r-done']), snap), [], 'a hand-back wake leaves out a task under no plan');
  const close = await w.atClose(snap);
  assert.deepStrictEqual(close && close.task_ids, ['t-mine'], 'the idle close names every open task');
});

// ---- stall-wake-first-slot: the first wake of a stall takes the reminder slot the store's span has already reached, so a stall ... ----
{
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const MIN = 60000;
const W = 1000000;
const LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'merged', id: `i-${id}`, passed: true }, ...over });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const base = (tasks) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } });
const stalled = (seq = 100, at = W) => base([done('X', { seq, written_at: at, integration: { state: 'not_merged', into: null } }), review('X')]);
const clock = (t0) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (c) => createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: (p) => p === LIVE });
// Polls every 10 s for `total` ms. -> [{ at: ms since the first poll, wake }]
function drive(c, w, snap, total, seen = new Map()) {
  const out = [], from = c.t, end = c.t + total;
  while (c.t <= end) { for (const wake of w.poll(seen, snap, [worker('bx')])) out.push({ at: c.t - from, wake }); c.tick(10000); }
  return out;
}
const ids = (out) => out.map((o) => wakeId(RUN, o.wake));

test('a stall first seen with the slot already high gives one wake at the threshold, the next after a full interval', () => {
  // The rows were written 124 min - 110 s before the first poll, so at the threshold the span the store shows is 10 s into slot 6.
  const age = 124 * MIN - 110000; // the first wake lands 10 s past a slot boundary
  const c = clock(W + age), w = mk(c);
  const out = drive(c, w, stalled(), 70 * MIN);
  const slot = RM.indexOf(age + 120000);
  assert.strictEqual(slot, 6);
  assert.strictEqual(out.length, 2, out.map((o) => `${o.at}: ${o.wake.text}`).join('\n'));
  assert.ok(out[0].at >= 120000 && out[0].at < 130000, `first wake at the threshold, got ${out[0].at}`);
  assert.match(ids(out)[0], new RegExp(`:r${slot}:stalled`), 'the first wake is the reached slot, not a time wake followed by it');
  assert.match(out[0].wake.text, /^belay: reminder, still stalled 2 h \d min on the same state/);
  assert.match(ids(out)[1], new RegExp(`:r${slot + 1}:stalled`));
  assert.ok(out[1].at - out[0].at >= 59 * MIN, `the next reminder a full interval later, got ${out[1].at - out[0].at}`);
});

test('a watcher over rows a day old (a host that slept) sends one wake in the first minutes, never two', () => {
  const c = clock(W + 47.5 * 60 * MIN), w = mk(c); // half an hour from the hourly reminders' next time (47 h 4 min, 48 h 4 min)
  const out = drive(c, w, stalled(), 10 * MIN);
  assert.strictEqual(out.length, 1, out.map((o) => `${o.at}: ${o.wake.text}`).join('\n'));
  assert.match(ids(out)[0], /:r\d+:stalled/);
});

test('a normal stall keeps its first wake at the threshold and each reminder at its time', () => {
  const c = clock(W + 10000);
  const out = drive(c, mk(c), stalled(), 80 * MIN);
  const at10 = out.map((o) => Math.round((o.at + 10000) / 10000) * 10000);
  assert.deepStrictEqual(at10, [130000, 4 * MIN, 8 * MIN, 16 * MIN, 32 * MIN, 64 * MIN]);
  assert.match(out[0].wake.text, /^belay: stalled \d+s/);
  assert.ok(!/:r\d+:stalled/.test(ids(out)[0]), 'the first wake of a stall seen as it began is the time wake');
  assert.strictEqual(new Set(ids(out)).size, out.length);
});

test('a stall that clears and a new one that begins later each get their own first wake', () => {
  const c = clock(W + 10000), w = mk(c), seen = new Map();
  const first = drive(c, w, stalled(), 3 * MIN, seen);
  assert.strictEqual(first.length, 1);
  const m = c.t; // the run moves: a row is rewritten, then it goes quiet again
  const second = drive(c, w, stalled(101, m), 3 * MIN, seen);
  assert.strictEqual(second.length, 1, second.map((o) => o.wake.text).join('\n'));
  assert.ok(second[0].at >= 120000 && second[0].at < 130000);
  assert.notStrictEqual(ids(first)[0], ids(second)[0]);
  // and a third after the second ended: a changed row starts the span afresh, so it is its own stall with its own plain first wake
  c.tick(50 * MIN);
  const third = drive(c, w, stalled(102, c.t - 40 * MIN), 3 * MIN, seen);
  assert.strictEqual(third.length, 1, third.map((o) => o.wake.text).join('\n'));
  assert.notStrictEqual(ids(third)[0], ids(second)[0]);
});
}

// ---- stall-wake-follow-up-step: a follow-up task is not "nobody assigned, no policy step due" while the plan's follow_up step that ... ----
{
const RUN = 'r1';
const PLAN = { review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold', follow_up: 'plan' };
const task = (o) => ({ seq: 1, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: 1, ...o });
const evaluated = (by, at = 10) => ({ handoff: { by, at }, results: { trigger: 'release', evaluated_at: at + 10, executable: true, passed: true, checks: [{ kind: 'command', argv: ['npm', 'test'], passed: true, exit_code: 0 }] } });
const verdict = (by) => ({ policy: null, policy_rev: null, acceptance: { verdict: true }, handoff: { by, at: 30 }, results: { trigger: 'release', evaluated_at: 40, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', findings: [{ severity: 'should-fix', title: 'tests run only in UTC' }] } }] } });
const handBack = (wid, ids) => ({ absorbed: [{ worker_id: wid, task_ids: ids }], pending: new Map() });
const stepRow = (over) => ({ seq: 9, run_id: RUN, step: 'follow_up', task_id: 'W', outcome: 'started', trigger_table: 'task', trigger_id: 'R', trigger_seq: 6, claimant_pid: 1, at: 900, ...over });

// W: built, reviewed (the review holds with a should-fix finding) and merged. F: the follow-up the plan's step has just written, open and not yet assigned.
const rows = (over = {}) => [
  task({ id: 'W', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'R' }, integration: { state: 'merged' }, ...over.work }),
  task({ id: 'R', state: 'done', seq: 6, depends_on: ['W'], ...verdict('rv') }),
  task({ id: 'F', seq: 12, policy: null, policy_rev: null, policy_made: true, depends_on: ['W'], follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'W', root: 'W' }, ...over.follow }),
];
const snapOf = (steps, over) => ({ runId: RUN, tasks: rows(over), integrations: [], steps });

test('the step in flight on the work: the follow-up it has just written is carried, so no stall wake names it', () => {
  const snap = snapOf([stepRow()]);
  assert.deepStrictEqual(untaken(snap), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), snap), [], 'no wake after the hand-back while the step is in flight');
});

test('the step that made it ended having assigned it: the follow-up is assigned, so nothing is named either', () => {
  const assigned = snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })], { follow: { state: 'assigned', lease: { id: 'l1', holder: 'coder-a', holder_role: 'worker', expired: false } } });
  assert.deepStrictEqual(untaken(assigned), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), assigned), []);
});

test('the opposite: a follow-up row with no step at work and none due is still a stall, named once', () => {
  for (const [why, steps, over] of [
    ['the step ended without assigning', [stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })], {}],
    ['the step failed', [stepRow({ outcome: 'exception', finished_at: 901, error: 'E_INTERNAL: boom' })], {}],
    ['no step row at all', [], {}],
    ['a step in flight on another work only', [stepRow({ task_id: 'W2' })], {}],
  ]) {
    const snap = snapOf(steps, over);
    assert.deepStrictEqual(untaken(snap), ['F'], why);
    const w = createStallWatcher({ core: null, runId: RUN });
    const out = w.poll(handBack('rv', ['R']), snap);
    assert.strictEqual(out.length, 1, `${why}: one wake`);
    assert.deepStrictEqual(out[0].task_ids, ['F'], why);
    assert.match(out[0].text, /nobody is assigned, no policy step due: F\.$/, why);
    assert.deepStrictEqual(w.poll(new Map(), snap), [], `${why}: told once`);
  }
});

test('the opposite, plan off: a work whose plan has no follow_up leaves its follow-up row named', () => {
  const snap = snapOf([], { work: { policy: { review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' } } });
  assert.deepStrictEqual(untaken(snap), ['F']);
  assert.strictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), snap).length, 1);
});

test('the seam: the same snapshot before and after the step ends decides the wake (in flight, then ended without assigning)', () => {
  const w = createStallWatcher({ core: null, runId: RUN });
  assert.deepStrictEqual(w.poll(handBack('rv', ['R']), snapOf([stepRow()])), [], 'in flight: nothing');
  const after = snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })]);
  assert.deepStrictEqual(untaken(after), ['F'], 'the step has ended and the follow-up is still open: it is named');
  const due1 = due(after).filter((c) => c.step === 'follow_up');
  assert.deepStrictEqual(due1, [], 'the plan has no follow_up step due for it: the stall is the orchestrator\'s');
});

// ---- the stale read: tasks read before the assignment, steps after the step ended ----
// The snapshot below is exactly that: F open (read before the step assigned it) and the step over with `row_ref: task:F` (read after). The wake is decided on it;
// before it leaves, the tasks it names are read again, and `now` says what the store holds at that moment.
const stale = () => snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })]);
const storeOf = (byId) => ({ task: { get: async ({ task_id }) => { const v = byId[task_id]; if (v instanceof Error) throw v; return v; } } });
const assignedF = { id: 'F', state: 'assigned', lease: { id: 'l1', holder: 'coder-a', holder_role: 'worker', released_at: null, expired: false } };
const openF = { id: 'F', state: 'open', lease: null };

test('the stale read, the soak\'s order: the step assigned the task between the two reads, so the wake is dropped before it leaves', async () => {
  const w = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  const first = w.poll(handBack('rv', ['R']), stale());
  assert.strictEqual(first.length, 1, 'decided on the stale rows, the wake names F');
  assert.deepStrictEqual(await w.settle(first), [], 'the re-read finds F assigned: nothing is sent');
  assert.deepStrictEqual(w.record().raised, [], 'and nothing is recorded as raised');
  const again = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  assert.deepStrictEqual(await again.pollSettled(handBack('rv', ['R']), stale()), []);
});

test('the opposite: the re-read finds the task still open, so the wake is sent once, as it was', async () => {
  const w = createStallWatcher({ core: storeOf({ F: openF }), runId: RUN });
  const plain = createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), stale());
  const out = await w.pollSettled(handBack('rv', ['R']), stale());
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['F']);
  assert.strictEqual(out[0].text, plain[0].text, 'the same text, byte for byte');
  assert.deepStrictEqual(await w.pollSettled(new Map(), stale()), [], 'once');
});

test('a wake naming two tasks of which one got assigned names only the other, and says so in its own words', async () => {
  const G = task({ id: 'G', seq: 13, policy: null, policy_rev: null, policy_made: true, depends_on: ['W'], follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'W', root: 'W' } });
  const snap = { ...stale(), tasks: [...stale().tasks, G] };
  const w = createStallWatcher({ core: storeOf({ F: assignedF, G: { id: 'G', state: 'open', lease: null } }), runId: RUN });
  const first = w.poll(handBack('rv', ['R']), snap);
  assert.deepStrictEqual(first[0].task_ids, ['F', 'G']);
  assert.match(first[0].text, /2 open tasks nobody is assigned, no policy step due: F, G\.$/);
  const out = await w.settle(first);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['G']);
  assert.match(out[0].text, /1 open task nobody is assigned, no policy step due: G\.$/);
  assert.deepStrictEqual(w.record().raised.map((r) => r.task_ids), [['G']]);
});

test('a re-read that fails keeps the wake: the task stays named, because a possibly late wake is better than a stall nobody hears', async () => {
  const w = createStallWatcher({ core: storeOf({ F: Object.assign(new Error('store unreachable'), { code: 'E_INTERNAL' }) }), runId: RUN });
  const out = await w.pollSettled(handBack('rv', ['R']), stale());
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['F']);
  const gone = createStallWatcher({ core: storeOf({ F: null }), runId: RUN });
  assert.strictEqual((await gone.pollSettled(handBack('rv', ['R']), stale())).length, 1, 'a task the re-read cannot find stays named too');
});

test('only the hand-back wake is re-read: a time wake is left as it was', async () => {
  const w = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  const timeWake = { event: 'stalled', worker_id: `stall-time:${RUN}:abc`, task_ids: ['F'], text: 't' };
  assert.deepStrictEqual(await w.settle([timeWake]), [timeWake]);
});
}

// ---- stall-wake-red: a red branch withholds every other integrate in due() (policy-rounds.cjs redOf) while the plan ... ----
{
const { untaken } = require('../../src/run/stall-wake.cjs');

const T = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });

// X merged and its checks failed (red), its fix F1 is open. B is held, reviewed and not merged. C depends on B and is open.
function rows() {
  const i1 = { id: 'i1', run_id: 'r1', seq: 30, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', passed: false, task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
  const X = T('X', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed: false } });
  const RX = T('RX', { seq: 6, state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  const B = T('B', { seq: 7, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bw', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RB' }, integration: { state: 'not_merged', into: null } });
  const RB = T('RB', { seq: 8, state: 'done', acceptance: { verdict: true }, depends_on: ['B'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  const F1 = T('F1', { seq: 40, state: 'assigned', repairs: 'X', depends_on: ['X'] });
  const C = T('C', { seq: 50, policy: PLAN, policy_rev: 1, depends_on: ['B'] });
  const steps = [{ seq: 50, run_id: 'r1', step: 'fix_checks', task_id: 'X', outcome: 'done', row_ref: 'task:F1', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, at: 35 }];
  return { runId: 'r1', tasks: [X, RX, B, RB, F1, C], integrations: [i1], steps, roundSteps: steps, failures: [], rounds: { caps: { max: 2, hard: null } } };
}

test('a work the red hold withholds is carried: the task depending on it is not named while the fix round runs', () => {
  const snap = rows();
  assert.deepStrictEqual(due(snap).filter((c) => c.step === 'integrate'), [], 'due() withholds B behind the red');
  assert.deepStrictEqual(untaken(snap), [], 'the plan carries B to its merge, so C is not free');
});

test('with the red gone (the fix cancelled) nothing carries B and C is named only if B is not due either', () => {
  const snap = rows();
  snap.tasks.find((t) => t.id === 'F1').state = 'cancelled';
  assert.deepStrictEqual(due(snap).filter((c) => c.step === 'integrate').map((c) => c.task_id), ['B'], 'the hold is released: B is due again');
  assert.deepStrictEqual(untaken(snap), [], 'B is due, so it is carried the ordinary way');
});

test('at the fix cap nothing is at work on the red: what waits behind the held work is named again', () => {
  const snap = rows();
  snap.tasks = snap.tasks.filter((t) => t.id !== 'F1'); snap.steps = []; snap.roundSteps = [];
  snap.rounds = { caps: { max: 0, hard: null } };
  assert.deepStrictEqual(due(snap), [], 'at the cap the plan takes no step (E2 is raised)');
  assert.deepStrictEqual(untaken(snap), ['C'], 'the safety net names C: nobody is carrying B');
});

test('a work held for its commit fix whose fix was cancelled carries nothing: its dependent is named', () => {
  const rel2 = rel(2);
  const W = T('W', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bw', at: 1 }, results: { ...rel2, uncommitted: true, uncommitted_paths: ['a.txt'] }, review: { state: 'holds', review_id: 'RW' }, integration: { state: 'not_merged', into: null } });
  const F = T('F', { seq: 9, state: 'cancelled', repairs: 'W', depends_on: ['W'] });
  const RW = T('RW', { seq: 8, state: 'done', acceptance: { verdict: true }, depends_on: ['W'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  const D = T('D', { seq: 50, policy: PLAN, policy_rev: 1, depends_on: ['W'] });
  const steps = [{ seq: 1, run_id: 'r1', step: 'fix_commit', task_id: 'W', outcome: 'done', row_ref: 'task:F', trigger_table: 'task', trigger_id: 'W', trigger_seq: 5, at: 6 }];
  const snap = { runId: 'r1', tasks: [W, RW, F, D], integrations: [], steps, roundSteps: steps, failures: [], rounds: { caps: { max: 2, hard: null } } };
  const held = require('../../src/run/policy-rounds.cjs');
  const rf = held.ctxOf({ runId: 'r1', tasks: snap.tasks, steps, failures: [], caps: snap.rounds.caps, integrations: [] });
  assert.ok(held.commitHeld(W, rf), 'W is held for its commit fix');
  assert.ok(untaken(snap).includes('D'), 'nothing is at work on the commit hold: D is named');
});

test('an open fix on an unrelated task does not silence a red X at the cap: C is still named', () => {
  const snap = rows();
  snap.tasks = snap.tasks.filter((t) => t.id !== 'F1'); snap.steps = []; snap.roundSteps = [];
  snap.rounds = { caps: { max: 0, hard: null } };
  const U = T('U', { seq: 60, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bu', at: 1 }, results: rel(2), review: { state: 'refuted', review_id: 'RU' } });
  snap.tasks.push(U, T('FU', { seq: 61, state: 'assigned', repairs: 'U', depends_on: ['U'] }));
  assert.deepStrictEqual(untaken(snap), ['C'], 'the fix of U carries U, not the hold on X');
});
}
