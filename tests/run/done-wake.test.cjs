'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// done-wake.test.cjs — ADR 0074 amendment 4, "implementation done": the plan-first run's one routine wake. The condition, clause by clause, from
// store rows alone; the watcher sends it once per state, and a later fix and merge make a new one.

const { test } = require('node:test');
const assert = require('node:assert');
const { doneOf, wakeOf } = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { wakeId } = require('../../src/run/wake-pipe.cjs');
const DRD = require('../../src/run/done-read.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (id, of) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' } });
const merged = (over = {}) => ({ id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef', ...over });
const snap = (over = {}) => ({ runId: RUN, tasks: [work('A'), review('R-A', 'A'), work('B'), review('R-B', 'B')], integrations: [merged()], steps: [], ...over });

test('done: every task done, every planned work reviewed and merged, the newest integration passed, nothing halted, due or in flight', () => {
  const d = doneOf(snap());
  assert.ok(d, 'done');
  assert.strictEqual(d.n, 2);
  assert.match(d.key, /^i1@01234567#[0-9a-f]{6}$/);
  assert.match(d.text, /^belay: implementation done: 2 works merged \(2 planned\) at 01234567, checks passed\. Fix tasks 0, conflict 0\. Reviews 2 held, 0 refuted\./);
  assert.ok(Buffer.byteLength(d.text) <= PW.WAKE_TEXT_MAX - 15, 'one wake line inside the wake cap, with room for the delivery ref');
  assert.deepStrictEqual(wakeOf(RUN, d), { event: 'policy_done', worker_id: `done:${RUN}`, turn: 0, seq: null, key: d.key, text: d.text, summary: d.summary });
});

test('not done, clause by clause', () => {
  assert.strictEqual(doneOf(snap({ tasks: [work('A', { state: 'released' }), review('R-A', 'A')] })), null, '1: a task not done');
  assert.strictEqual(doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), { ...work('C'), policy: null, state: 'open' }] })), null, '1: any task of the run, planned or not');
  assert.strictEqual(doneOf(snap({ tasks: [work('A', { review: { review_id: 'R-A', state: 'refuted' } }), review('R-A', 'A')] })), null, '2: a review that does not hold');
  assert.strictEqual(doneOf(snap({ tasks: [work('A', { integration: { state: 'conflict' } }), review('R-A', 'A')] })), null, '2: not merged');
  assert.strictEqual(doneOf(snap({ integrations: [merged({ passed: false })] })), null, '3: the merged head failed its checks');
  assert.strictEqual(doneOf(snap({ integrations: [merged(), merged({ id: 'i2', seq: 30, state: 'conflict', passed: null })] })), null, '3: the newest integration is not a clean merge');
  assert.strictEqual(doneOf(snap({ integrations: [] })), null, '3: nothing merged at all');
  assert.strictEqual(doneOf(snap({ steps: [{ run_id: RUN, seq: 5, step: 'integrate', outcome: 'started' }] })), null, '4: a step in flight');
  assert.strictEqual(doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), { ...work('B'), state: 'open' }] }), [{ exception: 'E8', task_id: 'B', lifted: false }]), null, '4: a halted task still open');
  assert.strictEqual(doneOf(snap({ tasks: [{ ...work('A'), policy: null }, review('R-A', 'A')] })), null, 'no planned work: a run with no plan is never "done" by belay');
  assert.strictEqual(doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), { ...work('X'), state: 'cancelled', integration: null }] })) && true, true, 'a cancelled task does not count');
});

test('the watcher sends the done wake once per state; a later merge makes a new one', async () => {
  let s = snap();
  const core = {
    task: { list: async () => ({ tasks: s.tasks }) },
    integration: { list: async () => ({ integrations: s.integrations }) },
    policy: { list: async () => ({ rows: s.steps, last_seq: 0 }) },
    memory: { events: async () => ({ events: [] }) },
  };
  const w = PW.createPolicyWatcher({ core, runId: RUN, enabled: true });
  const dones = (evs) => evs.filter((e) => e.event === 'policy_done');
  assert.strictEqual(dones(await w.poll()).length, 1);
  assert.strictEqual(dones(await w.poll()).length, 0, 'the same state: no second wake');
  s = snap({ integrations: [merged(), merged({ id: 'i2', seq: 40, head_sha: 'feedfacecafe0000' })] });
  const again = dones(await w.poll());
  assert.strictEqual(again.length, 1);
  assert.match(again[0].text, /at feedface,/);
  assert.strictEqual(require('../../src/run/wake.cjs').wakeText(again[0]), again[0].text, 'the wake text is passed through as written');
  assert.ok(require('../../src/run/digest-wake.cjs').ridesDigest(again[0]), 'the digest follows the done wake');
});

test('the digest follows an exception or the done wake, not a routine wake', () => {
  const { ridesDigest } = require('../../src/run/digest-wake.cjs');
  assert.ok(ridesDigest({ event: 'evaluated', exception: 'E5' }));
  assert.ok(ridesDigest({ event: 'death', worker_id: 'w' }), 'a death is E4');
  assert.ok(ridesDigest({ event: 'budget_pause' }), 'E9');
  assert.ok(!ridesDigest({ event: 'turn_end', worker_id: 'w', turn: 2 }), 'a routine turn end carries none');
});

test('the run branch only; a merge whose checks were not run is done and says so; a plan that merges nothing needs no merge', () => {
  // A merge the orchestrator made into its own branch is not the run branch's newest.
  const other = merged({ id: 'iX', seq: 99, into_branch: 'release/1.0', passed: false });
  assert.ok(doneOf(snap({ integrations: [merged(), other] })), 'another branch does not decide');
  assert.strictEqual(doneOf(snap({ integrations: [other] })), null, 'nothing merged into the run branch: not done');
  // evaluate: false leaves passed null: done, and the wake says the checks were not run.
  const notRun = doneOf(snap({ integrations: [merged({ passed: null })] }));
  assert.ok(notRun);
  assert.strictEqual(notRun.checks, 'not_run');
  assert.match(notRun.text, /checks not run\./);
  assert.ok(doneOf(snap({ integrations: [merged({ state: 'evaluated' })] })), 'evaluated: merged, then checked');
  // A plan without integrate: reviews hold and tasks are done; no merge is needed.
  const noMerge = { ...PLAN }; delete noMerge.integrate;
  const tasks = [work('A', { policy: noMerge, integration: null }), review('R-A', 'A')];
  const d = doneOf({ runId: RUN, tasks, integrations: [], steps: [] });
  assert.ok(d);
  assert.strictEqual(d.checks, 'none');
  assert.match(d.text, /1 planned work done; the plan merges nothing\./);
  assert.doesNotMatch(d.text, /Unmerged/, 'a plan that merges nothing is said once, in the head');
  assert.deepStrictEqual(d.summary.not_merged, [{ id: 'A', why: 'plan merges nothing' }], 'the summary names it; the line does not repeat the plan');
});

test('a red head lifted by a merge with a check of its own is not reported as checks passed', () => {
  const own = (id, seq, checks, passed) => merged({ id, seq, state: 'evaluated', began_seq: seq, passed, checks });
  const red = own('i1', 20, [{ argv: ['npm', 'test'], task_ids: ['A'], passed: false }], false);
  const lifted = own('i2', 30, [{ argv: ['true'], source: 'integrate', passed: true }], true);
  const d = doneOf(snap({ integrations: [red, lifted] }));
  assert.ok(d);
  assert.strictEqual(d.checks, 'lifted');
  assert.match(d.text, /not re-run/);
  assert.doesNotMatch(d.text, /checks passed/);
  const rerun = own('i3', 40, [{ argv: ['npm', 'test'], task_ids: ['A'], passed: true }], true);
  assert.strictEqual(doneOf(snap({ integrations: [red, lifted, rerun] })).checks, 'passed', 'the failed check ran again and passed');
  // Covered, not lifted: a later plain merge ran the failed command inside a broader node --test one (the stored check lists it under `covered`).
  const nt = ['node', '--test', 'x.test.cjs'];
  const failedNt = own('i1', 20, [{ argv: nt, task_ids: ['A'], passed: false }], false);
  const folded = own('i2', 30, [{ argv: [...nt, 'y.test.cjs'], task_ids: ['A', 'C'], passed: true, covered: [{ argv: nt, task_ids: ['A'] }] }], true);
  assert.strictEqual(doneOf(snap({ integrations: [failedNt, folded] })).checks, 'passed');
  // Not lifted: a command that is both a task's acceptance and a run check runs once, stamped run-level, and keeps the task ids.
  const both = own('i2', 30, [{ argv: ['npm', 'run', 'other'], task_ids: ['A'], source: 'integrate', run_level: true, passed: true }], true);
  assert.strictEqual(doneOf(snap({ integrations: [red, both] })).checks, 'passed');
});

test('a refuted review a later review settled does not hold done back; an undecided one does', () => {
  const refuted = { ...review('R-old', 'A'), state: 'released', results: { trigger: 'release', evaluated_at: 5, executable: true, passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] } };
  assert.ok(doneOf(snap({ tasks: [work('A'), refuted, review('R-A', 'A')] })), 'A is decided by R-A: R-old is settled');
  const open = { ...review('R-new', 'A'), state: 'assigned', results: null };
  assert.strictEqual(doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), open] })), null, 'a review with no verdict yet holds it back');
});

test('should-fix findings left on a follow-up\'s own review are named in the done wake, as the work\'s are', () => {
  const sf = (id, of) => ({ ...review(id, of), results: { trigger: 'release', evaluated_at: 9, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', summary: 's', findings: [{ severity: 'should-fix', title: 'tidy it' }] } }] } });
  const F = work('F', { follows_up: { review_id: 'R-A', review_ids: ['R-A'], task_id: 'A', root: 'A' }, depends_on: ['A'], review: { review_id: 'R-F', state: 'holds' } });
  const tasks = [work('A'), sf('R-A', 'A'), F, sf('R-F', 'F')];
  const d = doneOf(snap({ tasks }));
  assert.ok(d, 'done');
  assert.deepStrictEqual(d.should_fix_left, ['F'], 'A\'s findings were followed up by F; F\'s own were left');
  assert.match(d.text, /Should-fix 1 on 1\./);
  assert.deepStrictEqual(d.summary.should_fix_open, { findings: 1, tasks: ['F'], reviews: ['R-F'] }, 'the review that raised the open findings is named at the task\'s index');
});

test('a halt on a finished task does not hold the done wake back, and the wake names it; a halt on work still open does', () => {
  const E1 = [{ exception: 'E1', task_id: 'A', field: 're_review', lifted: false }];
  const d = doneOf(snap(), E1);
  assert.ok(d, 'every task is done, reviewed and merged: the halt on A holds nothing back');
  assert.match(d.text, /Halted 1\./);
  assert.ok(Buffer.byteLength(d.text) <= PW.WAKE_TEXT_MAX - 15);
  const open = snap({ tasks: [work('A'), review('R-A', 'A'), work('B', { state: 'open' })] });
  assert.strictEqual(doneOf(open, [{ exception: 'E1', task_id: 'B', lifted: false }]), null, 'work still open: no done wake');
  assert.strictEqual(doneOf(open, E1), null, 'and a halt elsewhere does not make it done');
  assert.strictEqual(doneOf(snap(), [{ exception: 'E1', task_id: 'A', field: 'review', lifted: false }]), null, 'a missing review is work the plan never did: it holds');
  assert.strictEqual(doneOf(snap(), [{ exception: 'E8', task_id: 'A', field: 'fix', lifted: false }]), null, 'a failed step holds');
  assert.strictEqual(doneOf(snap({ steps: [{ run_id: RUN, seq: 5, step: 'integrate', outcome: 'started' }] }), E1), null, 'a step in flight still holds it back');
});

// Ids as the store makes them (uuids): nothing below may depend on a short readable id.
const U = (n) => `${String(n).repeat(8)}-aaaa-4bbb-8ccc-${String(n).repeat(12)}`;
const DS = require('../../src/run/done-summary.cjs');
const sfReview = (id, of, n = 1) => ({ ...review(id, of), results: { trigger: 'release', evaluated_at: 9, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', summary: 's', findings: Array.from({ length: n }, (_, i) => ({ severity: 'should-fix', title: `tidy ${i}` })) } }] } });
const withBuilder = (t, by) => ({ ...t, handoff: { by } });
const bare = (id, over = {}) => ({ ...work(id), policy: null, review: null, depends_on: [], integration: null, ...over });
const fix = (id, of, extra = {}) => ({ ...work(id), repairs: of, policy: null, review: null, integration: null, ...extra });

// The run shape the operator saw: 4 planned works, one with a should-fix finding that a follow-up answered, and the follow-up merged too (5 merged works).
function fiveMerged(over = {}) {
  const F = work('F', { follows_up: { review_id: 'R-A', review_ids: ['R-A'], task_id: 'A', root: 'A' }, depends_on: ['A'], review: { review_id: 'R-F', state: 'holds' } });
  return snap({ tasks: [withBuilder(work('A'), 'b1'), sfReview('R-A', 'A'), withBuilder(work('B'), 'b2'), review('R-B', 'B'), withBuilder(work('C'), 'b3'), review('R-C', 'C'), withBuilder(work('D'), 'b4'), review('R-D', 'D'),
    withBuilder(F, 'b5'), review('R-F', 'F'), fix('B-fix', 'B'), fix('C-cf', 'C', { conflict_fix: true })], ...over });
}

test('the done wake names every merged work (5 for 4 planned and a follow-up) and how each got there; the whole result is in the summary', () => {
  const d = doneOf(fiveMerged(), [], { spawned: 11, cost_usd: 3.456 });
  assert.ok(d, 'done');
  const s = d.summary;
  assert.deepStrictEqual(s.merged, { total: 5, planned: 4, follow_ups: 1, other: 0, via_fix: 1, via_conflict_fix: 1 });
  assert.deepStrictEqual(s.follow_ups, [{ id: 'F', state: 'done', merged: true }]);
  assert.deepStrictEqual(s.fix_tasks, { fix: 1, conflict: 1 });
  assert.deepStrictEqual(s.reviews, { held: 5, refuted: 0, unjudged: 0 });
  assert.deepStrictEqual(s.agents, { builders: 5, reviewers: 1, spawned: 11 });
  assert.strictEqual(s.workers_cost_usd, 3.46);
  assert.deepStrictEqual(s.not_merged, []);
  assert.match(d.text, /^belay: implementation done: 5 works merged \((4 planned, 1 follow-up\) )?/);
  assert.match(d.text, /5 works merged/);
  assert.ok(Buffer.byteLength(d.text) <= 206, `${Buffer.byteLength(d.text)} bytes: inside the wake cap less the ref`);
  assert.match(d.text, / See status last_done #[0-9a-f]{6}\.$/, 'a fact was left out of the line: the pointer says where the whole result is, and which one');
});

test('the facts the orchestrator acts on are counts that always come first: 3 not merged with uuid ids, by reason, none dropped', () => {
  const tasks = [withBuilder(work(U(1)), 'b1'), review(`R-${U(1)}`, U(1)), bare(U(2)), bare(U(3), { integration: { state: 'conflict' } }), { ...work(U(4)), state: 'cancelled', integration: null }];
  const d = doneOf(snap({ tasks }), [], { spawned: 3, cost_usd: 1 });
  assert.ok(d, 'unplanned and cancelled work does not hold the done wake back');
  assert.deepStrictEqual(d.summary.not_merged, [{ id: U(2), why: 'no plan' }, { id: U(3), why: 'conflict' }, { id: U(4), why: 'cancelled' }]);
  assert.match(d.text, /^belay: implementation done: 1 work merged/);
  assert.match(d.text, / Unmerged 3 \(no plan 1, conflict 1, cancelled 1\)\./);
  assert.match(d.text, /Ids: unmerged 2222, 3333, 4444\./, 'short prefixes that differ, in the room that is left');
  assert.ok(Buffer.byteLength(d.text) <= 206, `${Buffer.byteLength(d.text)} bytes`);
});

test('1 not merged and 2 should-fix findings on 2 tasks: the should-fix count is never the clause that gives way', () => {
  const tasks = [withBuilder(work(U(1)), 'b1'), sfReview(`R-${U(1)}`, U(1), 1), withBuilder(work(U(2)), 'b2'), sfReview(`R-${U(2)}`, U(2), 1), bare(U(3), { integration: { state: 'failed' } })];
  const d = doneOf(snap({ tasks }), [], { spawned: 3, cost_usd: 1 });
  assert.ok(d);
  assert.match(d.text, / Unmerged 1 \(failed 1\)\. Should-fix 2 on 2\./);
  assert.deepStrictEqual(d.summary.should_fix_open.tasks, [U(1), U(2)]);
});

test('the worst case fits: every reason present with large counts, should-fix and halted, in the 206-byte body', () => {
  const reasons = ['conflict', 'failed', 'cancelled', 'no plan', 'abandoned'];
  const not_merged = reasons.flatMap((why) => Array.from({ length: 99 }, (_, i) => ({ id: `${why}-${i}-0000000000000000`, why })));
  const s = { works: 99, planned_works: 99, merged: { total: 99, planned: 90, follow_ups: 5, other: 4, via_fix: 9, via_conflict_fix: 9 }, follow_ups: [], fix_tasks: { fix: 99, conflict: 99 }, reviews: { held: 99, refuted: 99, unjudged: 99 },
    should_fix_open: { findings: 99, tasks: Array.from({ length: 99 }, (_, i) => `sf-${i}-00000000000000`) }, not_merged, agents: { builders: 99, reviewers: 99, spawned: 199 }, workers_cost_usd: 123.45, plan_merges: true };
  const text = DS.textOf(s, { own: 'belay/integrate/some-run', sha: '0123456789abcdef'.slice(0, 8), checks: 'checks not run', integrates: true, finished: 99 });
  assert.ok(Buffer.byteLength(text) <= 206, `${Buffer.byteLength(text)} bytes: ${text}`);
  assert.match(text, / Unmerged 495 \(conflict 99, failed 99, cancelled 99, no plan 99, other 99\)\. Should-fix 99 on 99\. Halted 99\./);
  assert.match(text, / See status last_done\.$/);
  // and with a no-merge plan
  const text2 = DS.textOf({ ...s, not_merged: not_merged.map((x) => ({ ...x, why: x.why === 'cancelled' ? 'cancelled' : x.why })) }, { own: null, sha: null, checks: null, integrates: false, finished: 99 });
  assert.ok(Buffer.byteLength(text2) <= 206, `${Buffer.byteLength(text2)} bytes`);
});

test('the reason is the plan\'s unless the merge itself failed: a no-merge plan whose tasks have trees is not "not_merged"', () => {
  const noMerge = { ...PLAN }; delete noMerge.integrate;
  const tasks = [work('A', { policy: noMerge, integration: { state: 'not_merged' } }), review('R-A', 'A'), work('B', { policy: noMerge, integration: { state: 'not_merged' } }), review('R-B', 'B')];
  const d = doneOf({ runId: RUN, tasks, integrations: [], steps: [] });
  assert.ok(d);
  assert.deepStrictEqual(d.summary.not_merged, [{ id: 'A', why: 'plan merges nothing' }, { id: 'B', why: 'plan merges nothing' }]);
  assert.match(d.text, /^belay: implementation done: 2 planned works done; the plan merges nothing\./);
  assert.doesNotMatch(d.text, /Unmerged|not_merged/);
  // a merge that conflicted keeps its own word
  const c = doneOf(snap({ tasks: [...fiveMerged().tasks, bare('H', { integration: { state: 'conflict' } })] }));
  assert.deepStrictEqual(c.summary.not_merged, [{ id: 'H', why: 'conflict' }]);
});

test('reviews are counted by verdict: a review that could not judge is neither held nor refuted', () => {
  const unjudged = { ...review('R-old', 'A'), state: 'released', results: { trigger: 'release', evaluated_at: 5, executable: false, passed: false, checks: [] } };
  const refuted = { ...review('R-ref', 'A'), state: 'released', results: { trigger: 'release', evaluated_at: 6, executable: true, passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] } };
  const d = doneOf(snap({ tasks: [work('A'), unjudged, refuted, review('R-A', 'A')] }));
  assert.ok(d);
  assert.deepStrictEqual(d.summary.reviews, { held: 1, refuted: 1, unjudged: 1 });
  assert.match(d.text, /Reviews 1 held, 1 refuted, 1 unjudged\./);
});

test('a work merged through a conflict fix with a dependent merged after it, and a follow-up refuted then fixed, count as before', () => {
  const dep = { ...work('D2'), depends_on: ['C'], handoff: { by: 'b9' } };
  const F = work('F', { follows_up: { review_id: 'R-A', review_ids: ['R-A'], task_id: 'A', root: 'A' }, depends_on: ['A'], review: { review_id: 'R-F2', state: 'holds' } });
  const refutedF = { ...review('R-F1', 'F'), state: 'released', results: { trigger: 'release', evaluated_at: 5, executable: true, passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] } };
  const tasks = [work('A'), sfReview('R-A', 'A'), work('C'), review('R-C', 'C'), fix('C-cf', 'C', { conflict_fix: true }), dep, review('R-D2', 'D2'), F, refutedF, fix('F-fix', 'F'), review('R-F2', 'F-fix')];
  const d = doneOf(snap({ tasks }));
  assert.ok(d);
  assert.deepStrictEqual(d.summary.merged, { total: 4, planned: 3, follow_ups: 1, other: 0, via_fix: 1, via_conflict_fix: 1 });
  assert.deepStrictEqual(d.summary.reviews, { held: 4, refuted: 1, unjudged: 0 });
});

test('the agents line says what it knows: the count carries a plus when the worker list was not read, and the cost says it is the workers\' or unread', () => {
  const d = doneOf(fiveMerged(), [], { missing: ['workers'] });
  assert.deepStrictEqual(d.summary.unread, ['workers']);
  assert.strictEqual(d.summary.agents.spawned, null);
  assert.strictEqual(d.summary.workers_cost_usd, null);
  const simple = doneOf(snap(), [], { spawned: 3, cost_usd: 1.234 });
  assert.match(simple.text, /Agents 3 \(0 builders, 1 reviewer\), workers \$1\.23\./);
  const unread = doneOf(snap(), [], { missing: ['workers'] });
  assert.match(unread.text, /Agents 1\+ \(0 builders, 1 reviewer\), cost unread\./);
});

test('the watcher reads the workers once, records the whole result as a run_done receipt, and says a failed read in the summary', async () => {
  const recorded = [];
  const mk = (workerList) => ({
    task: { list: async () => ({ tasks: snap().tasks }) }, integration: { list: async () => ({ integrations: snap().integrations }) }, policy: { list: async () => ({ rows: [], last_seq: 0 }) },
    memory: { events: async () => ({ events: [] }), recordEvent: async (a) => { recorded.push(a); return {}; } }, worker: { list: workerList }, run: { get: async () => ({ run: { id: RUN } }) },
  });
  const w = PW.createPolicyWatcher({ core: mk(async () => ({ workers: [{ id: 'b1', run_id: RUN, cost_usd: 1.25 }, { id: 'rv', run_id: RUN, cost_usd: 0.5 }, { id: 'old', run_id: 'other', cost_usd: 99 }] })), runId: RUN, enabled: true });
  const ev = (await w.poll()).find((e) => e.event === 'policy_done');
  assert.ok(ev);
  assert.match(ev.text, /Agents 2 \(.*\), workers \$1\.75\./);
  assert.strictEqual(recorded.length, 1);
  assert.strictEqual(recorded[0].kind, 'run_done');
  assert.deepStrictEqual(JSON.parse(recorded[0].message), JSON.parse(JSON.stringify(ev.summary)));
  const w2 = PW.createPolicyWatcher({ core: mk(async () => { throw new Error('boom'); }), runId: RUN, enabled: true });
  const ev2 = (await w2.poll()).find((e) => e.event === 'policy_done');
  assert.deepStrictEqual(ev2.summary.unread, ['workers']);
});

test('ids: whole when the clause fits, else the shortest prefix that tells them apart, never two equal names', () => {
  const names = ['billable-followup-1', 'billable-fix-report'];
  assert.strictEqual(DS.idsText(names, 3, 'full'), 'billable-followup-1, billable-fix-report');
  const pre = DS.idsText(names, 3, 'pre').split(', ');
  assert.strictEqual(new Set(pre).size, 2, pre.join('|'));
  assert.ok(pre.every((p, i) => names[i].startsWith(p)) && pre.every((p) => p.length >= 4), pre.join('|'));
  assert.strictEqual(pre[0], 'billable-fo', 'the shortest that is unique');
  // in a line: two unmerged hand-made works named like that (nothing else to crowd them out)
  const tasks = [withBuilder(work('A'), 'b1'), review('R-A', 'A'), bare('billable-followup-1'), bare('billable-fix-report')];
  const d = doneOf(snap({ tasks }), [], { spawned: 2, cost_usd: 0 });
  assert.ok(d);
  assert.match(d.text, /Ids: unmerged billable-followup-1, billable-fix-report\./);
  // squeezed (a long head and every optional fact), the prefixes stand in and still differ
  const s = { works: 40, planned_works: 40, merged: { total: 40, planned: 30, follow_ups: 5, other: 5, via_fix: 3, via_conflict_fix: 2 }, follow_ups: [], fix_tasks: { fix: 7, conflict: 2 }, reviews: { held: 40, refuted: 3, unjudged: 0 },
    should_fix_open: { findings: 0, tasks: [] }, not_merged: names.map((id) => ({ id, why: 'no plan' })), agents: { builders: 9, reviewers: 4, spawned: 14 }, workers_cost_usd: 12.5, plan_merges: true };
  const text = DS.textOf(s, { own: 'belay/integrate/a-long-run-name-here', sha: '0123456789abcdef'.slice(0, 8), checks: 'checks passed', integrates: true, ref: 'abc123' });
  assert.ok(Buffer.byteLength(text) <= 206, text);
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) { const parts = shown[1].split(', '); assert.strictEqual(new Set(parts).size, parts.length, text); }
});

test('the three action counts and the pointer survive any count: 3- and 4-digit counts, both with a merge and without', () => {
  const reasons = ['conflict', 'failed', 'cancelled', 'no plan', 'abandoned'];
  for (const per of [99, 999, 9999]) {
    const not_merged = reasons.flatMap((why) => Array.from({ length: per }, (_, i) => ({ id: `${why}-${i}-0000000000000000`, why })));
    const s = { works: per, planned_works: per, merged: { total: per, planned: per, follow_ups: 0, other: 0, via_fix: per, via_conflict_fix: per }, follow_ups: [], fix_tasks: { fix: per, conflict: per }, reviews: { held: per, refuted: per, unjudged: per },
      should_fix_open: { findings: per, tasks: Array.from({ length: per }, (_, i) => `sf-${i}-00000000000000`) }, not_merged, agents: { builders: per, reviewers: per, spawned: per }, workers_cost_usd: 1234.56, plan_merges: true };
    for (const integrates of [true, false]) {
      const text = DS.textOf(s, { own: 'belay/integrate/some-run', sha: '01234567', checks: 'checks not run', integrates, finished: per, ref: 'abc123' });
      assert.ok(Buffer.byteLength(text) <= 206, `${per} ${integrates}: ${Buffer.byteLength(text)} bytes: ${text}`);
      assert.ok(text.includes(` Unmerged ${per * 5} (conflict ${per}, failed ${per}, cancelled ${per}, no plan ${per}, other ${per}).`), text);
      assert.ok(text.includes(` Should-fix ${per} on ${per}.`) && text.includes(` Halted ${per}.`), text);
      assert.ok(text.endsWith(' See status last_done #abc123.'), text);
    }
  }
});

test('a record that could not be written is not pointed to; a second watcher, or a restarted one, writes no second row for the same key', async () => {
  const recorded = [];
  const mk = (over = {}) => ({
    task: { list: async () => ({ tasks: fiveMerged().tasks }) }, integration: { list: async () => ({ integrations: snap().integrations }) }, policy: { list: async () => ({ rows: [], last_seq: 0 }) },
    memory: { events: async (a) => ({ events: recorded.filter((r) => (a.kinds || []).includes(r.kind)) }), recordEvent: async (a) => { recorded.push(a); return {}; } }, worker: { list: async () => ({ workers: [] }) }, run: { get: async () => ({ run: { id: RUN } }) },
    ...over,
  });
  // 1. the write fails: the line points nowhere
  const failing = mk({ memory: { events: async () => ({ events: [] }), recordEvent: async () => { throw new Error('store busy'); } } });
  const evFail = (await PW.createPolicyWatcher({ core: failing, runId: RUN, enabled: true }).poll()).find((e) => e.event === 'policy_done');
  assert.ok(evFail);
  assert.doesNotMatch(evFail.text, /See status/, 'nothing was recorded, so nothing is pointed to');
  // 2. a write: one row, and the line carries the key\'s short form
  const ev1 = (await PW.createPolicyWatcher({ core: mk(), runId: RUN, enabled: true }).poll()).find((e) => e.event === 'policy_done');
  assert.strictEqual(recorded.length, 1);
  assert.match(ev1.text, / See status last_done #[0-9a-f]{6}\.$/);
  assert.ok(ev1.text.endsWith(`#${require('../../src/core/done-log.cjs').refOf(recorded[0].key)}.`), 'the ref on the line is the ref status returns');
  // 3. another watcher (a restart resets its memory of what it sent) finds the row and writes nothing
  const ev2 = (await PW.createPolicyWatcher({ core: mk(), runId: RUN, enabled: true }).poll()).find((e) => e.event === 'policy_done');
  assert.ok(ev2);
  assert.strictEqual(recorded.length, 1, 'one row per done key');
  assert.match(ev2.text, / See status last_done #/, 'and the line still points to the row that exists');
});

test('a prefix is shown only if it names one task among ALL the run\'s tasks; otherwise the ids are left out and the counts stand', () => {
  const shown = ['billable-followup-1', 'billable-fix-report'];
  // unique among the shown ones ("billable-fo", "billable-fi"), but "billable-fix-other" shares the second's prefix: it must be longer
  const everyone = [...shown, 'billable-fix-other', 'billable-follow-x'];
  const pre = DS.idsText(shown, 3, 'pre', everyone);
  assert.ok(pre, pre);
  const parts = pre.split(', ');
  for (const [i, p] of parts.entries()) assert.strictEqual(everyone.filter((a) => a.startsWith(p)).length, 1, `"${p}" names one task`);
  assert.ok(shown[0].startsWith(parts[0]) && shown[1].startsWith(parts[1]));
  // a prefix that cannot be made to name one task (an id that is a prefix of another is shown whole or not at all)
  assert.strictEqual(DS.idsText(['aaaa-1', 'aaaa-1-b'], 3, 'pre', ['aaaa-1', 'aaaa-1-b']), 'aaaa-1, aaaa-1-', 'a whole id is its own name; the other is the prefix that names it alone');
  const longer = DS.idsText(['xxxx-1a', 'xxxx-1b'], 3, 'pre', ['xxxx-1a', 'xxxx-1b', 'xxxx-1a-copy']).split(', ');
  assert.deepStrictEqual(longer.map((p) => ['xxxx-1a', 'xxxx-1b'].some((n) => n.startsWith(p))), [true, true]);
  assert.ok(longer.every((p) => ['xxxx-1a', 'xxxx-1b', 'xxxx-1a-copy'].filter((a) => a.startsWith(p)).length === 1 || ['xxxx-1a', 'xxxx-1b'].includes(p)), longer.join('|'));
  // "Ids: unmerged bill +2" cannot occur: through the line, with other tasks that share the head of every name
  const names = ['billable-1', 'billable-2', 'billable-3'];
  const tasks = [withBuilder(work('A'), 'b1'), review('R-A', 'A'), ...names.map((n) => bare(n)), bare('billable-4'), bare('billable-5')];
  const d = doneOf(snap({ tasks }), [], { spawned: 1, cost_usd: 0 });
  const ids = /Ids: unmerged ([^.]*(?:\.\d)?[^.]*)\./.exec(d.text);
  if (ids) for (const p of ids[1].replace(/ \+\d+$/, '').split(', ')) assert.strictEqual(tasks.filter((t) => t.id.startsWith(p)).length, 1, `"${p}" names one task: ${d.text}`);
});

// ---- done-wake-id: the interactive wake id is `<run>:<worker_id>:<event>:<turn>:<seq>` (wake-pipe.cjs wakeId) and the ... ----
{
const { wakeOf } = require('../../src/run/done-wake.cjs');

const mod = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'src', 'mod', 'hooks', 'wake', 'core.mjs')).href);
const done = (key) => wakeOf('run-1', { key, text: 'belay: done', summary: {} });
const line = (ev) => JSON.stringify({ id: wakeId('run-1', ev), text: ev.text });

test('two different done states of one run get two ids and the mod submits both', async () => {
  const M = await mod();
  const a = done('int-1@7'), b = done('int-2@12');
  assert.notStrictEqual(wakeId('run-1', a), wakeId('run-1', b));
  const delivered = new Set();
  const first = M.parseLine(line(a));
  assert.strictEqual(M.decide(first, delivered), 'submit');
  delivered.add(first.id);
  assert.strictEqual(M.decide(M.parseLine(line(b)), delivered), 'submit', 'a later done state is told');
});

test('a tasks-keyed done state (nothing integrated) also changes its id with the key', () => {
  assert.notStrictEqual(wakeId('run-1', done('tasks@9')), wakeId('run-1', done('tasks@14')));
});

test('the same done state computed twice, or by a restarted publisher, has one id and is delivered once', async () => {
  const M = await mod();
  const id1 = wakeId('run-1', done('int-1@7')), id2 = wakeId('run-1', done('int-1@7'));
  assert.strictEqual(id1, id2);
  const delivered = new Set([M.parseLine(line(done('int-1@7'))).id]);
  assert.strictEqual(M.decide(M.parseLine(line(done('int-1@7'))), delivered), 'skip');
});

// The key itself (done-wake.cjs doneOf): added work without an integrate in a run whose plans integrate is a new done state; a cleanup write is not.
const { doneOf } = require('../../src/run/done-wake.cjs');
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const NOINT = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (id, of) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' } });
const merged = (over = {}) => ({ id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef', ...over });
const snap = (over = {}) => ({ runId: RUN, tasks: [work('A'), review('R-A', 'A')], integrations: [merged()], steps: [], ...over });

test('added work with no integrate, newest integration unchanged: a new done key', () => {
  const a = doneOf(snap());
  const c = doneOf(snap({ tasks: [work('A'), review('R-A', 'A'), work('C', { policy: NOINT, integration: null }), review('R-C', 'C')] }));
  assert.ok(a && c);
  assert.notStrictEqual(a.key, c.key);
});

test('a cleanup write (rows appended, seqs moved) leaves the done key and wake id unchanged', () => {
  const a = doneOf(snap());
  const b = doneOf(snap({ tasks: [work('A', { seq: 30 }), review('R-A', 'A')], integrations: [merged({ seq: 25 })] }));
  assert.strictEqual(a.key, b.key);
  assert.strictEqual(wakeId(RUN, wakeOf(RUN, a)), wakeId(RUN, wakeOf(RUN, b)));
});
}

// ---- done-wake-order: integration.remove of an OLDER integration's tree appends a row for it (core ... ----
{
const test = require('node:test');
const { doneOf } = require('../../src/run/done-wake.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (id, of) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' } });
const I = (id, over) => ({ id, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: `${id}-0123456789abcdef`, ...over });
const snap = (ints) => ({ runId: RUN, tasks: [work('A'), review('R-A', 'A')], integrations: ints, steps: [] });

for (const [name, passed0] of [['a red older merge (passed: false)', false], ['a green older merge', true]]) {
  test(`${name}, its tree removed after the newest merged: done stays, with the same key`, () => {
    const before = doneOf(snap([I('i0', { seq: 15, began_seq: 1, passed: passed0, head_sha: 'aaaa0000' }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })]));
    assert.ok(before, 'done before the removal');
    const after = doneOf(snap([I('i0', { seq: 25, began_seq: 1, passed: passed0, head_sha: 'aaaa0000', removed_at: 99 }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })]));
    assert.deepStrictEqual(after && after.key, before.key, `before ${before.key}, after ${after && after.key}`);
    const ints = [I('i0', { seq: 25, began_seq: 1, passed: passed0, head_sha: 'aaaa0000', removed_at: 99 }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })];
    const report = DRD.derive({ all: snap(ints).tasks, integrations: ints, steps: [] }, { run: { id: RUN }, workers: [], last_done: { workers_cost_usd: 0 } });
    assert.strictEqual(report.head.commit, 'bbbb1111', 'the closing report names the same newest head as the done wake');
  });
}
}

// ---- done-wake-readable-ids: task ids that belay derives from their work (<work>-fix-N, <work>-review ...) run to 64 characters ... ----
{
const SUMMARY = (ids) => ({ works: 40, planned_works: 40, merged: { total: 40, planned: 30, follow_ups: 5, other: 5, via_fix: 3, via_conflict_fix: 2 }, follow_ups: [], fix_tasks: { fix: 7, conflict: 2 }, reviews: { held: 40, refuted: 3, unjudged: 0 },
  should_fix_open: { findings: 0, tasks: [] }, not_merged: ids.map((id) => ({ id, why: 'no plan' })), agents: { builders: 9, reviewers: 4, spawned: 14 }, workers_cost_usd: 12.5, plan_merges: true });
const OPTS = { own: 'belay/integrate/a-long-run-name-here', sha: '01234567', checks: 'checks passed', integrates: true, ref: 'abc123' };

test('64-character derived ids sharing a 56-character start: the line fits and no two ids are written alike', () => {
  const start = 'billing-export-pipeline-for-the-quarterly-statements-job';
  assert.strictEqual(start.length, 56);
  const ids = [`${start}-fix-1`, `${start}-fix-2`, `${start}-review`, `${start}-fol`];
  for (const id of ids) assert.ok(id.length <= 64, id);
  const text = DS.textOf(SUMMARY(ids), OPTS);
  assert.ok(Buffer.byteLength(text) <= 206, `${Buffer.byteLength(text)} bytes: ${text}`);
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) {
    const parts = shown[1].split(', ');
    assert.strictEqual(new Set(parts).size, parts.length, 'never two equal names: ' + text);
    assert.ok(parts.every((p) => ids.some((id) => id.startsWith(p.replace(/ \+\d+$/, '')))), 'each shown name is an id or a prefix of one: ' + text);
  }
  assert.match(text, /Unmerged 4 /, 'the count of what is not merged is never dropped');
});

test('uuid-prefixed derived ids (42 characters): same guarantees', () => {
  const u = '0b6f4a9e-3c1d-4f7a-9e2b-8d5c6a7f1e30';
  const ids = [`${u}-fix-1`, `${u}-fix-2`, `${u}-review`];
  const text = DS.textOf(SUMMARY(ids), OPTS);
  assert.ok(Buffer.byteLength(text) <= 206, text);
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) { const parts = shown[1].split(', '); assert.strictEqual(new Set(parts).size, parts.length, text); }
});
}
