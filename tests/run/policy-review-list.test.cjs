'use strict';
require('../helpers/tmp.cjs');
// policy-review-list.test.cjs — a plan whose `review` is a LIST of review steps: each entry makes its own review of the work by its own reviewer, and the work
// merges only when every one holds (the rule is the derived review state's, tests/run/policy-panel.test.cjs). The REAL core and executor, a real merge;
// reviews are handed back and evaluated as the run manager does. A single object is pinned to what it always did.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const BG = require('../../src/run/build-gate.cjs');
const FUP = require('../../src/run/policy-follow-up.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { env, workDone, stepRows, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const LIST = { review: [{ worker: 'rv1' }, { worker: 'rv2' }], ...REST };
const note = (who, severity = 'blocking') => [{ severity, clause: 'a', note: `${who}-note` }];
const HOLDS = (findings = []) => ({ verdict: 'holds', summary: 'fine', findings });
const REFUTES = (who) => ({ verdict: 'refuted', summary: `${who} says no`, findings: note(who) });
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);

async function judge(e, review, result, rv, tree) {
  const w = await e.worker(rv, tree);
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, rv, `${review} is held by ${rv}`);
  await w.lease.release({ lease_id: lease.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: review, worktree: tree, trigger: 'release' });
}
const reviewsOfTask = (e, id) => e.raw("SELECT DISTINCT id FROM task WHERE depends_on = ? AND acceptance LIKE '%\"verdict\":true%' ORDER BY id", JSON.stringify([id])).map((r) => r.id);
const holderOf = (e, id) => e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', id)[0].holder;
const workNow = async (e, id) => (await tasksNow(e)).find((t) => t.id === id);
const fixesOf = (e, id) => e.raw('SELECT DISTINCT id FROM task WHERE repairs = ? ORDER BY id', id).map((r) => r.id);
// The plan's two reviews of a done work: -> { work, tree, x, byRv: { rv1: <review id>, rv2: <review id> } }.
async function start(e, plan = LIST) {
  const { work, tree } = await workDone(e, plan);
  await e.worker('rv1', tree); await e.worker('rv2', tree);
  const x = e.exec();
  const out = await x.tick();
  assert.deepStrictEqual(names(out), [['review', 'done'], ['review', 'done']], 'one review step per entry');
  const ids = reviewsOfTask(e, work.id);
  assert.strictEqual(ids.length, 2);
  const byRv = Object.fromEntries(ids.map((r) => [holderOf(e, r), r]));
  assert.deepStrictEqual(Object.keys(byRv).sort(), ['rv1', 'rv2']);
  return { work, tree, x, byRv };
}
async function fixed(e, fix, tree) {
  write(tree, `${fix}.txt`, 'fixed\n'); commit(tree, `fix ${fix}`);
  const w = await e.worker('builder-1', tree);
  const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', fix)[0];
  await w.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
  assert.strictEqual((await e.h.task.evaluate({ task_id: fix, trigger: 'release' }).catch(() => e.h.task.evaluate({ task_id: fix, worktree: tree, trigger: 'release' }))).state, 'done');
}

test('two named reviewers: each makes its own review; the work merges once, after the second holds', async () => {
  const e = await env('list-both-hold');
  try {
    const { work, tree, x, byRv } = await start(e);
    assert.deepStrictEqual(names(await x.tick()), [], 'level-triggered: no third review');
    await judge(e, byRv.rv1, HOLDS(), 'rv1', tree);
    const w1 = await workNow(e, work.id);
    assert.deepStrictEqual([w1.review.state, w1.review.panel.pending], ['pending', [byRv.rv2]]);
    assert.match(BG.mergeBlock(w1, {}).text, new RegExp(`waiting for review ${byRv.rv2}`));
    assert.deepStrictEqual(names(await x.tick()), [], 'one hold is not enough');
    await judge(e, byRv.rv2, HOLDS(), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'integrate').length, 1);
  } finally { await e.close(); }
});

test('one holds, one refutes: one fix with the refuter\'s findings, the refuter re-reviews, then the work merges', async () => {
  const e = await env('list-hold-refute');
  try {
    const { work, tree, x, byRv } = await start(e);
    await judge(e, byRv.rv1, HOLDS(), 'rv1', tree);
    await judge(e, byRv.rv2, REFUTES('rv2'), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
    const [fix] = fixesOf(e, work.id);
    assert.match((await e.h.task.get({ task_id: fix })).spec, /rv2-note/);
    await fixed(e, fix, tree);
    assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done']]);
    const rr = reviewsOfTask(e, fix);
    assert.deepStrictEqual(rr.map((r) => holderOf(e, r)), ['rv2']);
    await judge(e, rr[0], HOLDS(), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['integrate', 'done']]);
  } finally { await e.close(); }
});

test('both refute: one fix carries both sets and each refuter re-reviews it', async () => {
  const e = await env('list-both-refute');
  try {
    const { work, tree, x, byRv } = await start(e);
    await judge(e, byRv.rv1, REFUTES('rv1'), 'rv1', tree);
    await judge(e, byRv.rv2, REFUTES('rv2'), 'rv2', tree);
    assert.deepStrictEqual(names(await x.tick()), [['fix', 'done']]);
    const fixes = fixesOf(e, work.id);
    assert.strictEqual(fixes.length, 1);
    const spec = (await e.h.task.get({ task_id: fixes[0] })).spec;
    assert.match(spec, /rv1-note/); assert.match(spec, /rv2-note/);
    await fixed(e, fixes[0], tree);
    assert.deepStrictEqual(names(await x.tick()), [['re_review', 'done'], ['re_review', 'done']]);
    assert.deepStrictEqual(reviewsOfTask(e, fixes[0]).map((r) => holderOf(e, r)).sort(), ['rv1', 'rv2']);
  } finally { await e.close(); }
});

test('a reviewer who never hands back leaves the work not held, and the blocked line names the review', async () => {
  const e = await env('list-never');
  try {
    const { work, tree, x, byRv } = await start(e);
    await judge(e, byRv.rv1, HOLDS(), 'rv1', tree);
    await e.orch.worker.write({ id: 'rv2', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-rv2', last_event_at: Date.now(), worktree: tree });
    for (let n = 0; n < 2; n++) assert.deepStrictEqual(names(await x.tick()).filter((s) => s[0] === 'integrate'), []);
    const w = await workNow(e, work.id);
    assert.strictEqual(w.review.state, 'pending');
    assert.match(BG.mergeBlock(w, {}).text, new RegExp(`waiting for review ${byRv.rv2}, which has not answered`));
    assert.deepStrictEqual(due({ runId: RUN, tasks: await tasksNow(e), integrations: [] }).filter((c) => c.step === 'integrate'), []);
  } finally { await e.close(); }
});

test('a review the orchestrator made by hand for an unlisted reviewer is an extra one: both entries still review, and the work needs all three', async () => {
  const e = await env('list-hand');
  try {
    const { work, tree } = await workDone(e, LIST);
    await e.worker('rv1', tree); await e.worker('rv2', tree); await e.worker('rv3', tree);
    const hand = await e.orch.task.create({ spec: 'my review', depends_on: [work.id], acceptance: { verdict: true } });
    await e.orch.task.assign({ task_id: hand.id, worker_id: 'rv3' });
    const x = e.exec();
    const out = await x.tick();
    assert.deepStrictEqual(names(out), [['review', 'done'], ['review', 'done']], 'no entry is displaced: both entries review');
    const all = reviewsOfTask(e, work.id);
    assert.strictEqual(all.length, 3);
    assert.deepStrictEqual(all.map((r) => holderOf(e, r)).sort(), ['rv1', 'rv2', 'rv3']);
    assert.ok(!stepRows(e).some((s) => s.outcome === 'superseded'), 'and no displacement row is written');
  } finally { await e.close(); }
});

test('a plan of one entry in a list is the plan of the object, and a bad list is refused with its remedy, nothing written', async () => {
  const P = require('../../src/core/policy-plan.cjs');
  assert.deepStrictEqual(P.check({ review: [{ worker: 'a' }] }), P.check({ review: { worker: 'a' } }));
  assert.strictEqual(P.tag(P.check({ review: [{ worker: 'a' }, { spawn: { agent_type: 'reviewer' }, share: 's' }] })), 'r:a+spawn(reviewer)~s');
  assert.throws(() => P.check({ review: [] }), /lists 1 to 4 review steps/);
  assert.throws(() => P.check({ review: [{ worker: 'a' }, { worker: 'a' }] }), /repeats worker a: each entry is a different reviewer/);
  assert.throws(() => P.check({ review: [{ spawn: { agent_type: 'reviewer' }, share: 's' }, { spawn: { agent_type: 'reviewer' }, share: 's' }] }), /repeats share s/);
  assert.throws(() => P.check({ review: [{ worker: 'a' }, { worker: 'b' }, { worker: 'c' }, { worker: 'd' }, { worker: 'e' }] }), /lists 1 to 4/);
  const e = await env('list-refused');
  try {
    await assert.rejects(() => e.orch.task.create({ spec: 'x', policy: { review: [{ worker: 'a' }, { worker: 'a' }] } }), (x) => x.code === 'E_ARGS');
    assert.strictEqual((await tasksNow(e)).length, 0, 'nothing was written');
  } finally { await e.close(); }
});

test('a panel entry that names the work\'s own builder is refused at plan time when the same plan builds it, and at the step without leaving a review task behind', async () => {
  const P = require('../../src/core/policy-plan.cjs');
  assert.throws(() => P.check({ build: { worker: 'x' }, review: [{ worker: 'y' }, { worker: 'x' }] }), /review\[1\] names x, who builds this task in the same plan: a worker never reviews its own work/);
  const e = await env('list-self');
  try {
    const { work, tree } = await workDone(e, { review: [{ worker: 'builder-1' }, { worker: 'rv2' }], ...REST });
    await e.worker('rv2', tree);
    const out = await e.exec().tick();
    assert.deepStrictEqual(names(out), [['review', 'exception']], 'the work is halted for the pass, as a single step that fails is');
    assert.strictEqual(reviewsOfTask(e, work.id).length, 0, 'and no review task was made to stay unassigned');
  } finally { await e.close(); }
});

test('a spawned reviewer of the list that dies and cannot be restarted is replaced by a fresh one from its own entry', async () => {
  const { deadPid } = require('../core/helpers.cjs');
  const e = await env('list-dead-reviewer');
  try {
    await workDone(e, { review: [{ spawn: { agent_type: 'reviewer', effort: 'low' } }, { spawn: { agent_type: 'reviewer', effort: 'high' } }], ...REST });
    const spawned = [];
    const spawnFor = (c) => async (a) => { spawned.push(a); await e.worker(a.worker_id, a.worktree); await c.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    const x = e.exec({ spawnFor, restartWorker: async () => { throw Object.assign(new Error('no ready event'), { code: 'E_NO_READY' }); } });
    await x.tick();
    const second = spawned.find((a) => a.effort === 'high');
    await e.orch.worker.write({ id: second.worker_id, state: 'dead', pid: deadPid(), exit_code: 1, death_established_by: 'exit-event' });
    assert.deepStrictEqual(names(await x.tick()), [['relaunch', 'done']]);
    assert.deepStrictEqual([spawned.length, spawned[2].task_id, spawned[2].effort], [3, second.task_id, 'high']);
    assert.strictEqual(holderOf(e, second.task_id), spawned[2].worker_id);
  } finally { await e.close(); }
});

test('a single-object review step is byte for byte what it was: one candidate on the work\'s own row, no panel keys', async () => {
  const e = await env('list-single');
  try {
    const { work, tree } = await workDone(e, { review: { worker: 'rv1' }, ...REST });
    const c = due({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: [] }).filter((d) => d.step === 'review');
    assert.deepStrictEqual(c.map((d) => Object.keys(d).sort()), [['policy_rev', 'review', 'step', 'task_id', 'trigger', 'worker']]);
    assert.deepStrictEqual([c[0].review, c[0].worker, c[0].trigger.table, c[0].trigger.id], [{ worker: 'rv1' }, 'rv1', 'task', work.id]);
    await e.worker('rv1', tree);
    assert.deepStrictEqual(names(await e.exec().tick()), [['review', 'done']]);
  } finally { await e.close(); }
});

test('counts: the preview and the real create agree on a panel, with a share label on some entries', async () => {
  const e = await env('list-counts');
  try {
    const spawn = { agent_type: 'reviewer' };
    const panel = { review: [{ spawn }, { spawn, share: 'lbl' }] };
    const item = (id, plan) => ({ id, spec: `piece ${id}`, acceptance: { files_within_owned: true }, files_owned: [`${id}.txt`], policy: plan });
    const tasks = [item('a', panel), item('b', panel), item('c', { review: { spawn, share: 'one' } }), item('d', { review: { spawn, share: 'one' } })];
    const pre = await e.orch.task.create({ preview: true, tasks });
    const real = await e.orch.task.create({ tasks });
    assert.deepStrictEqual(pre.agents.reviewers, real.agents.reviewers, 'preview and create agree');
    assert.strictEqual(real.agents.reviewers, 1 + 1 + 1 + 1 + 0, 'a: its plain entry and the label; b: its plain entry (the label exists); c: the label one; d: none');
    assert.deepStrictEqual(pre.tasks[0].share, [{ label: 'lbl', reviewer: null }]);
    assert.strictEqual(pre.tasks[0].plan, 'r:spawn(reviewer)+spawn(reviewer)~lbl');
    assert.strictEqual(pre.tasks[2].share.label, 'one', 'a single object keeps its object-shaped share');
  } finally { await e.close(); }
});

test('a same-tree follow-up carrying two reviewers\' findings is re-checked by each of them', () => {
  const by = (w) => ({ by: w, at: 1 });
  const rows = [
    { id: 'R1', handoff: by('rv1') }, { id: 'R2', handoff: by('rv2') },
    { id: 'FU', handoff: by('builder-1'), follows_up: { review_id: 'R2', review_ids: ['R2', 'R1'], root: 'W', task_id: 'W' }, worktree: { inherited_from: 'W' } },
  ];
  const byId = new Map(rows.map((t) => [t.id, t]));
  assert.deepStrictEqual(FUP.raisers(byId.get('FU'), byId), ['rv2', 'rv1']);
  assert.strictEqual(FUP.raiser(byId.get('FU'), byId), 'rv2', 'the single reader is unchanged');
  const PP = require('../../src/run/review-panel.cjs');
  const items = PP.reviewItems({ id: 'FU', seq: 9 }, { review: { worker: 'plan-rv' } }, FUP.raisers(byId.get('FU'), byId));
  assert.deepStrictEqual(items.map((i) => [i.rv, i.k, i.trigger.table, i.trigger.id]), [['rv2', 0, 'run', 'FU|review|0@0'], ['rv1', 1, 'run', 'FU|review|1@0']]);
  assert.deepStrictEqual(items.map((i) => i.cfg), [{ worker: 'plan-rv' }, { worker: 'plan-rv' }], 'the plan\'s reviewer backs each when its raiser is gone');
});
