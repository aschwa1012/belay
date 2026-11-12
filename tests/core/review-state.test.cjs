'use strict';
// review-state.test.cjs — ADR 0060 decision 1: task.list and task.get carry `review`, where the work stands with its reviewers,
// derived from the review and fix task rows on every read. A work task stays `done` when its review is refuted; `review` is
// what says so. Real core against a sandbox store.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');

let dir, orch;
const workers = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, fix_hard_cap: 2, fix_hard_cap_source: 'run spec' });
});

after(async () => {
  for (const c of workers.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

let k = 0;
async function handBack(taskId, result, by = orch) { // by: the orchestrator of the run that owns the task
  const id = `w-${++k}`;
  await by.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now() });
  const w = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id, ...(by.runId ? { run_id: by.runId } : {}) }), embed: false }); // a worker acts for the run of the orchestrator that leased it
  workers.set(id, w);
  const a = await by.task.assign({ task_id: taskId, worker_id: id });
  return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', ...(result ? { result } : {}) });
}

async function doneWork(task, by = orch) {
  await handBack(task.id, { branch: 'b' }, by);
  assert.strictEqual((await by.task.evaluate({ task_id: task.id, worktree: dir })).state, 'done');
}

async function judge(task, verdict, by = orch) {
  const r = await by.task.create({ spec: `review ${task.id}`, depends_on: [task.id], acceptance: { verdict: true } });
  if (verdict) {
    await handBack(r.id, { verdict, summary: 's', findings: [] }, by);
    await by.task.evaluate({ task_id: r.id, worktree: dir });
  }
  return r;
}

const facts = ({ fix_rounds_used, max_fix_rounds, fix_hard_cap, fix_hard_cap_source, conflict_rounds_used, max_conflict_rounds, conflict_rounds_left, fix_hard_cap_left, panel, ...rest }) => rest; // the two fix-round facts are pinned in their own test
const reviewOf = async (id) => { const r = (await orch.task.get({ task_id: id })).review; return r && facts(r); };
const reviewFull = async (id) => (await orch.task.get({ task_id: id })).review;
const listed = async (id, states) => facts((await orch.task.list(states ? { states } : {})).tasks.find((t) => t.id === id).review);

test('work with no review reads null; a review not yet judged reads pending; one that holds reads holds', async () => {
  const w = await orch.task.create({ spec: 'work a', acceptance: PASS });
  await doneWork(w);
  assert.strictEqual(await reviewOf(w.id), null);
  const r = await judge(w, null);
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'pending', review_id: r.id, rounds: 0, rounds_left: 2 });
  assert.strictEqual(await reviewOf(r.id), null, 'a review task has no review of its own');
  const r2 = await orch.task.create({ spec: 'second review', depends_on: [w.id], acceptance: { verdict: true } });
  await orch.task.cancel({ task_id: r2.id });
  // A hand-back with no summary is a verdict check that is not executable: still pending, never refuted.
  await handBack(r.id, { verdict: 'refuted' });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  assert.strictEqual((await reviewOf(w.id)).state, 'pending');
  await handBack(r.id, { verdict: 'holds', summary: 'fine' });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'holds', review_id: r.id, rounds: 0, rounds_left: 2 }, 'a cancelled later review judged nothing');
});

test('refuted three times with fix_hard_cap 2: the work stays done and reads refuted with no rounds left, on list and get alike', async () => {
  const w = await orch.task.create({ spec: 'work b', acceptance: PASS });
  await doneWork(w);
  let r = await judge(w, 'refuted');
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r.id, rounds: 0, rounds_left: 2 });
  let fix;
  for (let n = 1; n <= 2; n++) {
    fix = await orch.task.fixFromReview({ review_id: r.id });
    assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r.id, rounds: n, rounds_left: 2 - n }, `fix ${n} made, not yet reviewed`);
    await doneWork(fix);
    r = await judge(fix, 'refuted');
  }
  const want = { state: 'refuted', review_id: r.id, rounds: 2, rounds_left: 0 };
  assert.strictEqual((await orch.task.get({ task_id: w.id })).state, 'done', 'the work task itself stays done');
  assert.deepStrictEqual(await reviewOf(w.id), want);
  assert.deepStrictEqual(await reviewOf(fix.id), want, 'a fix reads the same chain');
  assert.deepStrictEqual(await listed(w.id), want);
  assert.deepStrictEqual(await listed(w.id, ['done']), want, 'a state filter does not hide the reviews the state is derived from');
});

test('a fix whose review holds turns the whole chain to holds', async () => {
  const w = await orch.task.create({ spec: 'work c', acceptance: PASS });
  await doneWork(w);
  const r = await judge(w, 'refuted');
  const fix = await orch.task.fixFromReview({ review_id: r.id });
  await doneWork(fix);
  const r2 = await judge(fix, 'holds');
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'holds', review_id: r2.id, rounds: 1, rounds_left: 1 });
});

// A second review over the same task, judged by its own worker.
async function verdict(r, v) {
  await handBack(r.id, { verdict: v, summary: 's', findings: [] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
}

test('two reviewers: the decision made last decides, not the review made last, and a refutation no fix answers beats a holds', async () => {
  // The later-created review holds first while the earlier one has not answered: not held (every review of the head must hold). Then it refutes: refuted.
  const w = await orch.task.create({ spec: 'work d', acceptance: PASS });
  await doneWork(w);
  const r1 = await judge(w, null), r2 = await judge(w, null);
  await verdict(r2, 'holds');
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'pending', review_id: r1.id, rounds: 0, rounds_left: 2 }, 'a holds beside a review that has not answered is not a hold');
  assert.deepStrictEqual((await reviewFull(w.id)).panel, { of: 2, holds: 1, pending: [r1.id] });
  await verdict(r1, 'refuted');
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r1.id, rounds: 0, rounds_left: 2 });
  // A fix answers r1, and nothing has judged the fix yet: the last decision, r1's refutation, still reads, never r2's older holds.
  await orch.task.fixFromReview({ review_id: r1.id });
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r1.id, rounds: 1, rounds_left: 1 });
  // The other order: refuted first, then a holds; no fix answers the refutation, so it still decides.
  const v = await orch.task.create({ spec: 'work e', acceptance: PASS });
  await doneWork(v);
  const q1 = await judge(v, null), q2 = await judge(v, null);
  await verdict(q1, 'refuted');
  await verdict(q2, 'holds');
  assert.deepStrictEqual(await reviewOf(v.id), { state: 'refuted', review_id: q1.id, rounds: 0, rounds_left: 2 });
  // A fix takes it on; the refutation stands while the fix's review is under way (only a decision on it answers), and once that
  // review holds the chain holds.
  const fix = await orch.task.fixFromReview({ review_id: q1.id });
  await doneWork(fix);
  const q3 = await judge(fix, null);
  assert.deepStrictEqual(await reviewOf(v.id), { state: 'refuted', review_id: q1.id, rounds: 1, rounds_left: 1 });
  await verdict(q3, 'holds');
  assert.deepStrictEqual(await reviewOf(v.id), { state: 'holds', review_id: q3.id, rounds: 1, rounds_left: 1 });
});

test('rounds_left across runs: it is what the run of the newest fix would allow next, as task.create would answer', async () => {
  // A run's work is its own while it is live: the first run ends before another takes the next round.
  const first = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'run-a' }), embed: false });
  workers.set('run-a', first); first.runId = 'run-a';
  await first.run.attach({ adapter_pid: process.pid, fix_hard_cap: 2, fix_hard_cap_source: 'run spec' });
  const w = await first.task.create({ spec: 'work f', acceptance: PASS });
  await doneWork(w, first);
  const f1 = await first.task.fixFromReview({ review_id: (await judge(w, 'refuted', first)).id });
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: (await reviewOf(w.id)).review_id, rounds: 1, rounds_left: 1 });
  await doneWork(f1, first);
  const r2 = await judge(f1, 'refuted', first);
  await first.run.end({ exit_reason: 'test' });
  // Another run, capped at 1, takes the next round: two rounds in all, none left in that run.
  const other = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'run-b' }), embed: false });
  workers.set('run-b', other); other.runId = 'run-b';
  await other.run.attach({ adapter_pid: process.pid, fix_hard_cap: 1, fix_hard_cap_source: 'run spec' });
  const f2 = await other.task.fixFromReview({ review_id: r2.id });
  await doneWork(f2, other); // f2 is run-b's: only run-b's orchestrator assigns and evaluates it
  const r3 = await judge(f2, 'refuted', other);
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r3.id, rounds: 2, rounds_left: 0 });
  await assert.rejects(other.task.fixFromReview({ review_id: r3.id }), (e) => e.code === 'E_FIX_ROUNDS');
});

async function said(r, v, summary) {
  await handBack(r.id, { verdict: v, summary, findings: [{ severity: 'blocking', clause: 'a', note: `${summary}-finding` }] });
  await orch.task.evaluate({ task_id: r.id, worktree: dir });
}

test('a panel: a refutation stands over a later holds, while its fix is open and after the fix is cancelled; a cancelled fix answers nothing', async () => {
  const w = await orch.task.create({ spec: 'work g', acceptance: PASS });
  await doneWork(w);
  const b = await judge(w, null), a = await judge(w, null);
  await said(b, 'refuted', 'b-says');
  await said(a, 'holds', 'a-says');
  assert.deepStrictEqual((await reviewOf(w.id)).state, 'refuted');
  const f = await orch.task.fixFromReview({ review_id: b.id });
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: b.id, rounds: 1, rounds_left: 1 }, 'the fix is open: b stands');
  await orch.task.cancel({ task_id: f.id });
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: b.id, rounds: 1, rounds_left: 1 }, 'cancelled: b stands, and the round is spent');
  // The next fix takes b in again with a new refutation c: the cancelled fix covered nothing.
  const c = await judge(w, null);
  await said(c, 'refuted', 'c-says');
  const f2 = await orch.task.fixFromReview({ review_id: c.id });
  assert.deepStrictEqual(f2.answers, [b.id, c.id]);
});

test('two refuters: one fix takes in both, either review returns it, and a refutation decided after the fix needs its own round', async () => {
  const w = await orch.task.create({ spec: 'work h', acceptance: PASS });
  await doneWork(w);
  const r1 = await judge(w, null), r2 = await judge(w, null);
  await said(r1, 'refuted', 'first-refuter');
  await said(r2, 'refuted', 'second-refuter');
  const f = await orch.task.fixFromReview({ review_id: r1.id });
  assert.deepStrictEqual(f.answers, [r1.id, r2.id]);
  assert.match(f.spec, /first-refuter-finding/);
  assert.match(f.spec, /second-refuter-finding/);
  const again = await orch.task.fixFromReview({ review_id: r2.id });
  assert.deepStrictEqual([again.id, again.existing], [f.id, true], 'the second refuter is already in the open fix');
  // A third refutation, decided after the fix was made, is not in it: while that fix is still open it gets a fix of its own.
  const r3 = await judge(w, null);
  await said(r3, 'refuted', 'late-refuter');
  const f2 = await orch.task.fixFromReview({ review_id: r3.id });
  assert.notStrictEqual(f2.id, f.id);
  assert.deepStrictEqual([f2.existing, f2.answers], [undefined, [r3.id]]);
  assert.doesNotMatch(f2.spec, /first-refuter|second-refuter/);
  // f2's review holds: r3 is answered, but r1 and r2 are only f's to answer, and f is not reviewed yet.
  await doneWork(f2);
  await verdict(await judge(f2, null), 'holds');
  assert.deepStrictEqual((await reviewOf(w.id)).state, 'refuted', 'f2 answers r3 only');
  await doneWork(f);
  const fr = await judge(f, null);
  await verdict(fr, 'holds');
  // f answers two refutations: one review of it answers one of them (each refuter's own when there is one). The other stands until f is reviewed again.
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'refuted', review_id: r2.id, rounds: 2, rounds_left: 0 }, 'one review of f answers one of its two refutations');
  const fr2 = await judge(f, null);
  await verdict(fr2, 'holds');
  assert.deepStrictEqual(await reviewOf(w.id), { state: 'holds', review_id: fr2.id, rounds: 2, rounds_left: 0 });
});

test('a refutation decided in the same millisecond a fix was made is not answered by it (a fix row from before answers)', () => {
  const RS = require('../../src/core/review-state.cjs');
  const done = { state: 'done', results: { evaluated_at: 50, checks: [] } };
  const refuted = (id, dep, at) => ({ id, state: 'released', acceptance: { verdict: true }, depends_on: [dep], results: { evaluated_at: at, checks: [{ kind: 'verdict', executable: true, passed: false }] } });
  const w = { id: 'w', state: 'done', run_id: 'r' };
  const run = (fixBorn) => {
    const r = refuted('rv', 'w', 100);
    const f = { id: 'f', state: 'done', repairs: 'w', depends_on: ['w'], run_id: 'r' }; // no answers: a row from before the field
    const fr = { id: 'fr', ...done, acceptance: { verdict: true }, depends_on: ['f'], results: { evaluated_at: 200, checks: [] } };
    const ix = { byId: new Map([w, f, fr].map((t) => [t.id, t])), born: new Map([['w', { s: 1, at: 1 }], ['rv', { s: 2, at: 2 }], ['f', { s: 3, at: fixBorn }], ['fr', { s: 4, at: 150 }]]),
      rootOf: (t) => t.repairs || t.id, reviewsOf: new Map([['w', [r]], ['f', [fr]]]), fixesOf: new Map([['w', [f]]]), caps: new Map(), notice: new Map() };
    return RS.ofTask(w, ix).state;
  };
  assert.strictEqual(run(100), 'refuted', 'a tie is not an answer');
  assert.strictEqual(run(101), 'holds', 'a fix made after the refutation, whose review held, answers it');
});

test('the review carries the fix rounds this run has used and the limit that stops the plan (the hard cap when the run sets no max_fix_rounds)', async () => {
  const w = await orch.task.create({ spec: 'work facts', acceptance: PASS });
  await doneWork(w);
  const r = await judge(w, 'refuted');
  assert.deepStrictEqual([(await reviewFull(w.id)).fix_rounds_used, (await reviewFull(w.id)).max_fix_rounds], [0, 2], 'this file attaches a hard cap only: the plan stops at it');
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 1, fix_hard_cap: 2, fix_hard_cap_source: 'run spec' });
  await orch.task.fixFromReview({ review_id: r.id });
  const got = await reviewFull(w.id);
  assert.deepStrictEqual([got.fix_rounds_used, got.max_fix_rounds, got.rounds], [1, 1, 1]);
});

test('the review names a declared hard cap and where it came from', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
  const w = await orch.task.create({ spec: 'work cap source', acceptance: PASS });
  await doneWork(w);
  await judge(w, 'refuted');
  const got = await reviewFull(w.id);
  assert.deepStrictEqual([got.fix_hard_cap, got.fix_hard_cap_source, got.rounds_left, got.fix_default_cap], [5, 'run spec', 2, undefined], 'rounds_left counts to max_fix_rounds (2), not to the hard cap (5)');
});

test('the default hard cap nobody set is not a cap in the review: no fix_hard_cap, the default named apart, and the fixes past it counted', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 7, fix_hard_cap: 5, fix_hard_cap_source: 'default, no run timeout' });
  const w = await orch.task.create({ spec: 'work default cap', acceptance: PASS });
  await doneWork(w);
  let r = await judge(w, 'refuted');
  const view = async () => { const t = await orch.task.get({ task_id: w.id }), v = t.review; return [v.fix_hard_cap, v.fix_hard_cap_source, v.fix_hard_cap_left, v.fix_default_cap, t.fix_past_default_cap, v.max_fix_rounds, v.rounds_left]; };
  assert.deepStrictEqual(await view(), [null, null, null, 5, undefined, 7, 7], 'the plan limit is the stated 7, not held to the default');
  for (let n = 1; n <= 6; n++) {
    const fix = await orch.task.fixFromReview({ review_id: r.id });
    await doneWork(fix);
    r = await judge(fix, 'refuted');
  }
  assert.deepStrictEqual(await view(), [null, null, null, 5, 1, 7, 1], 'six fixes: one past the default, none refused');
  // where the fact is shown: the lean round string, belay notices (once for the task) and the done summary's count
  const list = (await orch.task.list({})).tasks, mine = list.find((t) => t.id === w.id);
  assert.strictEqual(require('../../src/mcp/views.cjs').compactTask(mine).review.fix, "6/7, past belay's default of 5 (no cap set)");
  const N = require('../../src/cli/cmd-notices.cjs');
  const ev = N.fixCapEvents(list.filter((t) => t.run_id === w.run_id), w.run_id);
  assert.deepStrictEqual(ev.map((e) => [e.kind, e.task_id, e.fix_rounds_used, e.default_cap, e.past]), [['fix_past_default_cap', w.id, 6, 5, 1]]);
  assert.match(N.renderText(ev, null).replace(/\s+/g, ' '), new RegExp(`task ${w.id} has 6 fix tasks, 1 past belay's default of 5; no cap was set for this run, so nothing was refused`));
  const tasks = list.filter((t) => t.run_id === w.run_id && t.state !== 'cancelled');
  const sum = require('../../src/run/done-summary.cjs').summaryOf({ runId: w.run_id, all: list, byId: new Map(list.map((t) => [t.id, t])), tasks, integrates: false });
  assert.strictEqual(sum.fix_tasks.past_default_cap, 1);
});

test('one honest counter: at the defaults (max_fix_rounds 2, hard cap 5) two fixes leave none before the plan stops, and the hard cap is named apart', async () => {
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'run spec', max_conflict_rounds: 3 });
  const w = await orch.task.create({ spec: 'work one counter', acceptance: PASS });
  await doneWork(w);
  let r = await judge(w, 'refuted');
  const view = async () => { const v = await reviewFull(w.id); return [v.fix_rounds_used, v.max_fix_rounds, v.rounds_left, v.fix_hard_cap, v.fix_hard_cap_left, v.conflict_rounds_used, v.max_conflict_rounds, v.conflict_rounds_left]; };
  assert.deepStrictEqual(await view(), [0, 2, 2, 5, 5, 0, 3, 3], 'fresh refutation');
  for (let n = 1; n <= 2; n++) {
    const fix = await orch.task.fixFromReview({ review_id: r.id });
    await doneWork(fix);
    r = await judge(fix, 'refuted');
  }
  assert.deepStrictEqual(await view(), [2, 2, 0, 5, 3, 0, 3, 3], 'rounds_left 0 (the plan stops) while the hard cap still has 3');
});
