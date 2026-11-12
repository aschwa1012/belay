'use strict';
require('../helpers/tmp.cjs');
// policy-panel.test.cjs — a work that two reviewers judge: the plan's review and a second one the orchestrator made by hand. The work merges only
// when every review of its current head holds; one refutation refutes it, and its fix carries every refuter's findings; every refuter re-reviews the
// fix; the should-fix findings of both holders are one follow-up; a reviewer who never answers leaves the work not held, and the blocked line names the
// review. The REAL core and executor (policy-review-env.cjs), a real merge; reviews are handed back and evaluated as the run manager does.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit, git } = require('../core/worktree-helpers.cjs');
const path = require('node:path');
const BG = require('../../src/run/build-gate.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, workDone, stepRows, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv1' }, ...REST };
const note = (who, severity = 'blocking') => [{ severity, clause: 'a', note: `${who}-note` }];
const HOLDS = (findings = []) => ({ verdict: 'holds', summary: 'fine', findings });
const REFUTES = (who) => ({ verdict: 'refuted', summary: `${who} says no`, findings: note(who) });
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);

// The reviewer takes the review task and hands back `result`; belay evaluates it in the work's tree.
async function judge(e, review, result, rv, tree) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, rv, `${review} is held by ${rv}`);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
// The orchestrator's own review of the work, by `rv`.
async function handReview(e, work, rv, tree) {
  const r = await e.orch.task.create({ spec: `second review of ${work.id}`, depends_on: [work.id], acceptance: { verdict: true } });
  await e.worker(rv, tree);
  await e.orch.task.assign({ task_id: r.id, worker_id: rv });
  return r.id;
}
// The work with the plan's review taken by rv1 and a second one by rv2: -> { work, tree, x, r1, r2 }.
async function panel(e, plan = PLAN, builder = 'builder-1') {
  const { work, tree } = await workDone(e, plan, { builder });
  await e.worker('rv1', tree);
  const x = e.exec();
  const first = await x.tick();
  assert.deepStrictEqual(names(first), [['review', 'done']]);
  const r1 = first.steps[0].row_ref.replace('task:', '');
  const r2 = await handReview(e, work, 'rv2', tree);
  return { work, tree, x, r1, r2, builder };
}
const workNow = async (e, id) => (await tasksNow(e)).find((t) => t.id === id);
const fixesOf = (e, id) => e.raw('SELECT DISTINCT id FROM task WHERE repairs = ? ORDER BY id', id).map((r) => r.id);
const leaseHolder = (e, id) => e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0].holder;
const reviewsOfTask = (e, id) => e.raw("SELECT DISTINCT id FROM task WHERE depends_on = ? AND acceptance LIKE '%\"verdict\":true%' ORDER BY id", JSON.stringify([id])).map((r) => r.id);
// The builder hands back the fix it was given, with a commit in the work's tree; belay evaluates it.
async function fixed(e, fix, tree, builder) {
  write(tree, `${fix}.txt`, 'fixed\n'); commit(tree, `fix ${fix}`);
  const w = await e.worker(builder, tree);
  const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fix)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
  const r = await e.h.task.evaluate({ task_id: fix, trigger: 'release' }).catch(() => e.h.task.evaluate({ task_id: fix, worktree: tree, trigger: 'release' }));
  assert.strictEqual(r.state, 'done');
}
const mergedNow = async (e, id) => ((await workNow(e, id)).integration || {}).state === 'merged';

test('both hold: the work is not merged on the first hold, and merges once, after the second', async () => {
  const e = await env('panel-both-hold');
  try {
    const { work, tree, x, r1, r2 } = await panel(e);
    await judge(e, r1, HOLDS(), 'rv1', tree);
    const w1 = await workNow(e, work.id);
    assert.strictEqual(w1.review.state, 'pending', 'a holds beside a review that has not answered is not a hold');
    assert.deepStrictEqual(w1.review.panel, { of: 2, holds: 1, pending: [r2] });
    assert.match(BG.mergeBlock(w1, {}).text, new RegExp(`waiting for review ${r2}, which has not answered`), 'the blocked line names the missing review');
    assert.deepStrictEqual(names(await x.tick()), [], 'nothing is merged');
    await judge(e, r2, HOLDS(), 'rv2', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'holds');
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    assert.ok(await mergedNow(e, work.id));
    assert.deepStrictEqual(names(await x.tick()), [], 'merged once');
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'integrate').length, 1);
  } finally { await e.close(); }
});

test('one holds, one refutes: no merge, one fix with the refuter\'s findings, the refuter re-reviews, then it merges', async () => {
  const e = await env('panel-hold-refute');
  try {
    const { work, tree, x, r1, r2, builder } = await panel(e);
    await judge(e, r1, HOLDS(), 'rv1', tree);
    await judge(e, r2, REFUTES('rv2'), 'rv2', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'refuted');
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']], 'no merge: the fix');
    const [fix] = fixesOf(e, work.id);
    assert.strictEqual(leaseHolder(e, fix), builder, 'the work\'s builder takes it');
    const row = await e.h.task.get({ task_id: fix });
    assert.deepStrictEqual(row.answers, [r2]);
    assert.match(row.spec, /rv2-note/);
    await fixed(e, fix, tree, builder);
    assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done']], 'the refuter re-reviews; the holder does not re-judge');
    const rr = reviewsOfTask(e, fix);
    assert.strictEqual(rr.length, 1);
    assert.strictEqual(leaseHolder(e, rr[0]), 'rv2');
    assert.deepStrictEqual(names(await x.tick()), [], 'the fix is not merged while its re-review is out');
    await judge(e, rr[0], HOLDS(), 'rv2', tree);
    const done = await workNow(e, work.id);
    assert.strictEqual(done.review.state, 'holds', 'rv1\'s hold stands and rv2\'s re-review holds');
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    assert.ok(await mergedNow(e, work.id));
  } finally { await e.close(); }
});

test('both refute: one fix carries both sets of findings, each refuter re-reviews it, and it holds only when both do', async () => {
  const e = await env('panel-both-refute');
  try {
    const { work, tree, x, r1, r2, builder } = await panel(e);
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    await judge(e, r2, REFUTES('rv2'), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
    const fixes = fixesOf(e, work.id);
    assert.strictEqual(fixes.length, 1, 'one fix, not one per reviewer');
    const row = await e.h.task.get({ task_id: fixes[0] });
    assert.deepStrictEqual([...row.answers].sort(), [r1, r2].sort());
    assert.match(row.spec, /rv1-note/);
    assert.match(row.spec, /rv2-note/);
    await fixed(e, fixes[0], tree, builder);
    const out = await x.tick();
    assert.deepStrictEqual(names(out), [['re_review', 'done'], ['re_review', 'done']], 'a re-review for each refuter');
    const rrs = reviewsOfTask(e, fixes[0]);
    assert.deepStrictEqual(rrs.map((r) => leaseHolder(e, r)).sort(), ['rv1', 'rv2']);
    const byHolder = Object.fromEntries(rrs.map((r) => [leaseHolder(e, r), r]));
    assert.deepStrictEqual(names(await x.tick()), [], 'level-triggered: no third re-review');
    await judge(e, byHolder.rv1, HOLDS(), 'rv1', tree);
    const half = await workNow(e, work.id);
    assert.notStrictEqual(half.review.state, 'holds', 'one of the two re-reviews holding is not a hold');
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'integrate'), [], 'no merge');
    await judge(e, byHolder.rv2, HOLDS(), 'rv2', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'holds');
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('a refutation waits for the reviewer who has not answered, so the fix carries both; one that never answers leaves the work not held', async () => {
  const e = await env('panel-never');
  try {
    const { work, tree, x, r1, r2 } = await panel(e);
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'skipped']], 'rv2 has not answered: the fix waits for its findings, as a wait row');
    assert.match(stepRows(e).find((s) => s.step === 'fix').error, new RegExp(`^E_NOT_NOW: waiting for reviewer rv2, busy with task ${r2}, waiting since \\d+`));
    assert.deepStrictEqual(names(await x.tick()), [], 'the wait is recorded once, not rewritten');
    assert.deepStrictEqual(fixesOf(e, work.id), []);
    const QN = require('../../src/run/queue-notice.cjs');
    const waiting = QN.queued(stepRows(e), Date.now() + 31 * 60 * 1000);
    assert.deepStrictEqual(waiting.map((q) => [q.worker, q.busy, q.steps]), [['rv2', r2, 1]], 'the 30-minute notice names the review');
    const w = await workNow(e, work.id);
    assert.deepStrictEqual(w.review.panel, { of: 2, holds: 0, pending: [r2], refuted: [r1] });
    assert.match(BG.mergeBlock(w, {}).text, new RegExp(`waiting for review ${r2}`));
    await judge(e, r2, REFUTES('rv2'), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
    const row = await e.h.task.get({ task_id: fixesOf(e, work.id)[0] });
    assert.match(row.spec, /rv1-note/);
    assert.match(row.spec, /rv2-note/);
  } finally { await e.close(); }
  const f = await env('panel-never-holds');
  try {
    const { work, tree, x, r1, r2 } = await panel(f);
    await judge(f, r1, HOLDS(), 'rv1', tree);
    await f.orch.worker.write({ id: 'rv2', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-rv2', last_event_at: Date.now(), worktree: tree }); // the second reviewer dies (an operator stop leaves the same rows)
    for (let n = 0; n < 2; n++) assert.deepStrictEqual(names(await x.tick()), [], 'nothing merges while rv2 is out');
    const w = await workNow(f, work.id);
    assert.deepStrictEqual([w.review.state, w.review.panel.pending], ['pending', [r2]]);
    assert.strictEqual(w.integration && w.integration.state === 'merged', false);
    assert.deepStrictEqual(due({ runId: RUN, tasks: await tasksNow(f), integrations: [] }).filter((c) => c.step === 'integrate'), []);
    await f.orch.task.cancel({ task_id: r2 }); // cancelled, it judges nothing and no longer blocks
    assert.strictEqual((await workNow(f, work.id)).review.state, 'holds');
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await f.close(); }
});

test('both hold with should-fix findings: one follow-up quotes both reviews', async () => {
  const e = await env('panel-should-fix', { max_follow_ups: 2 });
  try {
    const { work, tree, x, r1, r2 } = await panel(e, { ...PLAN, follow_up: 'plan' });
    const common = git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: path.dirname(common).split('\\').join('/') });
    await e.orch.worker.write({ id: 'builder-1', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-builder-1', last_event_at: Date.now(), worktree: tree }); // a follow-up in a tree of its own: the plan's builder is gone
    await judge(e, r1, HOLDS(note('rv1', 'should-fix')), 'rv1', tree);
    await judge(e, r2, HOLDS(note('rv2', 'should-fix')), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    const out = await x.tick();
    assert.deepStrictEqual(names(out).filter((s) => s[0] === 'follow_up'), [['follow_up', 'done']]);
    const ups = (await tasksNow(e)).filter((t) => t.follows_up);
    assert.strictEqual(ups.length, 1, 'one follow-up, not one per reviewer');
    assert.deepStrictEqual([...ups[0].follows_up.review_ids].sort(), [r1, r2].sort());
    assert.match(ups[0].spec, /rv1-note/);
    assert.match(ups[0].spec, /rv2-note/);
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'follow_up'), [], 'once');
  } finally { await e.close(); }
});

test('a single review keeps its steps byte for byte: the fix and the re-review are one candidate on the keys they always had', async () => {
  const e = await env('panel-single');
  try {
    const { work, tree } = await workDone(e, PLAN);
    await e.worker('rv1', tree);
    const x = e.exec();
    const r1 = (await x.tick()).steps[0].row_ref.replace('task:', '');
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    const w = await workNow(e, work.id);
    assert.strictEqual(w.review.panel, undefined, 'no panel facts for one review');
    const fixC = due({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: [] }).filter((c) => c.step === 'fix');
    assert.deepStrictEqual(fixC.map((c) => Object.keys(c).sort()), [['policy_rev', 'review_id', 'step', 'task_id', 'trigger', 'worker']]);
    assert.deepStrictEqual([fixC[0].trigger, fixC[0].worker, fixC[0].review_id], [{ table: 'task', id: r1, seq: (await e.h.task.get({ task_id: r1 })).seq }, 'builder-1', r1]);
    await x.tick();
    const [fix] = fixesOf(e, work.id);
    await fixed(e, fix, tree, 'builder-1');
    const rrC = due({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: [] }).filter((c) => c.step === 're_review');
    assert.deepStrictEqual(rrC.map((c) => [c.worker, c.review_id, c.trigger.id, c.panel]), [['rv1', r1, fix, undefined]]);
    assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done']]);
    assert.strictEqual(reviewsOfTask(e, fix).length, 1);
  } finally { await e.close(); }
});

test('the done wake and the summary count each review truthfully: one hold and one pending review is not a held work and not done', async () => {
  const e = await env('panel-done');
  try {
    const { work, tree, r1 } = await panel(e);
    await judge(e, r1, HOLDS(), 'rv1', tree);
    const tasks = await tasksNow(e);
    const { doneOf } = require('../../src/run/done-wake.cjs');
    const { summaryOf } = require('../../src/run/done-summary.cjs');
    assert.strictEqual(doneOf({ runId: RUN, tasks, integrations: [], steps: [] }), null, 'not done while a review is out');
    const s = summaryOf({ runId: RUN, all: tasks, byId: new Map(tasks.map((t) => [t.id, t])), tasks, integrates: [] });
    assert.deepStrictEqual(s.reviews, { held: 1, refuted: 0, unjudged: 1 });
    assert.notStrictEqual((await workNow(e, work.id)).review.state, 'holds');
  } finally { await e.close(); }
});

test('a multi-task review beside a single review of the work: the work holds only when every one does', async () => {
  const e = await env('panel-multi');
  try {
    const { work, tree, x, r1, r2 } = await panel(e);
    const other = await workDone(e, PLAN, { builder: 'builder-2', label: 'o' });
    const m = await e.orch.task.create({ spec: 'both', depends_on: [work.id, other.work.id], acceptance: { verdict: true } });
    await e.worker('rv3', tree);
    await e.orch.task.assign({ task_id: m.id, worker_id: 'rv3' });
    await judge(e, m.id, HOLDS(), 'rv3', tree);
    await judge(e, r1, HOLDS(), 'rv1', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'pending', 'the review ' + r2 + ' has not answered');
    await x.tick();
    assert.strictEqual(await mergedNow(e, work.id), false);
    await judge(e, r2, HOLDS(), 'rv2', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'holds');
  } finally { await e.close(); }
});

test('two refuters, the re-reviews coming back in either order: one fix, no second fix while a re-review is out, and every step of every tick is named', async () => {
  for (const order of [['rv1', 'rv2'], ['rv2', 'rv1']]) {
    const e = await env(`panel-order-${order[0]}`);
    try {
      const { work, tree, x, r1, r2, builder } = await panel(e);
      await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
      await judge(e, r2, REFUTES('rv2'), 'rv2', tree);
      assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
      const [fix] = fixesOf(e, work.id);
      await fixed(e, fix, tree, builder);
      assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done'], ['re_review', 'done']]);
      const byHolder = Object.fromEntries(reviewsOfTask(e, fix).map((r) => [leaseHolder(e, r), r]));
      await judge(e, byHolder[order[0]], HOLDS(), order[0], tree);
      assert.notStrictEqual((await workNow(e, work.id)).review.state, 'holds');
      assert.deepStrictEqual(names(await x.tick()), order[0] === 'rv1' ? [] : [['fix', 'skipped']], `${order[0]} first: the other re-review is out, so no second fix and no merge (rv2's refutation was the fix's key, so rv1's is the one that waits)`);
      assert.deepStrictEqual(fixesOf(e, work.id), [fix], 'one fix');
      await judge(e, byHolder[order[1]], HOLDS(), order[1], tree);
      assert.strictEqual((await workNow(e, work.id)).review.state, 'holds');
      assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
      assert.deepStrictEqual(stepRows(e).filter((s) => s.outcome === 'exception'), []);
    } finally { await e.close(); }
  }
});

test('a review of the work the orchestrator makes after the re-review held is still waited for: the work is not merged past it', async () => {
  const e = await env('panel-late-review');
  try {
    const { work, tree, x, r1, builder } = await panel(e);
    const r2 = (await e.orch.task.get({ task_id: (reviewsOfTask(e, work.id)).find((r) => r !== r1) })).id;
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    await judge(e, r2, HOLDS(), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
    const [fix] = fixesOf(e, work.id);
    await fixed(e, fix, tree, builder);
    assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done']]);
    const rr = reviewsOfTask(e, fix)[0];
    await judge(e, rr, HOLDS(), 'rv1', tree);
    assert.strictEqual((await workNow(e, work.id)).review.state, 'holds');
    const decidedAt = (await e.h.task.get({ task_id: rr })).results.evaluated_at;
    while (Date.now() <= decidedAt) await new Promise((r) => setImmediate(r)); // a review made in the very millisecond of the decision is not after it
    const late = await handReview(e, work, 'rv3', tree);
    const w = await workNow(e, work.id);
    assert.strictEqual(w.review.state, 'pending', 'the review made after the last decision counts');
    assert.deepStrictEqual(names(await x.tick()), [], 'nothing merges');
    assert.strictEqual(await mergedNow(e, work.id), false);
    await judge(e, late, HOLDS(), 'rv3', tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('the same refuter\'s re-review of a fix is made once, even under another claim key', async () => {
  const e = await env('panel-same-refuter');
  try {
    const { work, tree, r1, builder, x } = await panel(e);
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    const r2 = reviewsOfTask(e, work.id).find((r) => r !== r1);
    await judge(e, r2, HOLDS(), 'rv2', tree);
    await x.tick();
    const [fix] = fixesOf(e, work.id);
    await fixed(e, fix, tree, builder);
    const claim = async (seq) => (await e.h.policy.claim({ step: 're_review', trigger: { table: 'task', id: fix, seq }, task_id: work.id, worker_id: 'rv1' })).row.seq;
    const mk = (seq) => e.h.policyAs(seq).task.create({ spec: 're-review', acceptance: { verdict: true }, depends_on: [fix] });
    const first = await mk(await claim(900001));
    const second = await mk(await claim(900002));
    assert.deepStrictEqual([second.id, second.existing], [first.id, true], 'the same step for the same worker is one review');
    assert.strictEqual(reviewsOfTask(e, fix).length, 1);
  } finally { await e.close(); }
});

test('a fix waiting for a review nobody holds says so, is not grouped under a worker by the notice, and the row is rewritten when the review is assigned', async () => {
  const e = await env('panel-unheld');
  try {
    const { work, tree, x, r1, r2 } = await panel(e);
    await judge(e, r2, HOLDS(), 'rv2', tree);
    const unheld = (await e.orch.task.create({ spec: 'a second look', depends_on: [work.id], acceptance: { verdict: true } })).id; // made, assigned to nobody
    await judge(e, r1, REFUTES('rv1'), 'rv1', tree);
    const stepsNow = () => stepRows(e).filter((s) => s.step === 'fix');
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'fix'), [['fix', 'skipped']]);
    const first = stepsNow()[0].error;
    assert.match(first, new RegExp(`^E_NOT_NOW: waiting for review ${unheld}, which no worker holds, waiting since \\d+; assign it or cancel it`));
    assert.doesNotMatch(first, /unassigned|reviewer/);
    const QN = require('../../src/run/queue-notice.cjs');
    assert.deepStrictEqual(QN.queued(stepRows(e), Date.now() + 31 * 60 * 1000), [], 'no pseudo-worker queue: the notice has nothing to say about a busy worker');
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'fix'), [], 'the row is written once while nothing changes');
    const since = Number(/waiting since (\d+)/.exec(first)[1]);
    await e.worker('rv2', tree);
    await e.orch.task.assign({ task_id: unheld, worker_id: 'rv2' });
    assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'fix'), [['fix', 'skipped']], 'rewritten when the review has a holder');
    const second = stepsNow()[0].error;
    assert.match(second, new RegExp(`^E_NOT_NOW: waiting for reviewer rv2, busy with task ${unheld}, waiting since ${since}`), 'the wait keeps its start');
    assert.deepStrictEqual(QN.queued(stepRows(e), since + 31 * 60 * 1000).map((q) => [q.worker, q.busy]), [['rv2', unheld]]);
  } finally { await e.close(); }
});
