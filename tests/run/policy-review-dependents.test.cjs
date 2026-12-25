'use strict';
require('../helpers/tmp.cjs');
// policy-review-dependents.test.cjs — a task that depends on a review starts once the review holds and the work it judged is merged (or, when no plan merges it, is done), in a
// tree that has that work (core/review-deps.cjs). Real core and git for the round trip; pure rows for the readers.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { ready } = require('../../src/run/policy-carried.cjs');
const RMW = require('../../src/core/review-merge-wait.cjs');

const test = guarded(nodeTest);

test('a task that depends on a held review is built once the reviewed work is merged, from the run\'s branch', async () => {
  const e = await M.env({ label: 'review-dependent' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const t = await e.orch.task.create({ id: 'W', spec: 'write a.txt', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, 'the work');
    assert.strictEqual((await M.handBack(e, 'build-w', t, undefined, wt)).state, 'done');
    const { review } = await M.reviewed(e, t, 'w', 'holds');
    const d = await e.orch.task.create({ id: 'D', spec: 'use a.txt', acceptance: M.PASS, depends_on: [review.id], policy: { ...M.PLAN, build: { spawn: { agent_type: 'coder', worker_id: 'bld-d' } } } });
    assert.strictEqual(d.start, 'after W (merged, checks green)');
    const spawned = [];
    const x = e.exec({ spawnFor: (stepCore) => async (a) => { spawned.push(a); await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; } });
    await x.tick(); await x.tick();
    assert.deepStrictEqual(M.stepsOf(e).map((s) => [s.step, s.task_id, s.outcome]), [['integrate', 'W', 'done'], ['build', 'D', 'done']]);
    assert.ok(fs.existsSync(`${spawned[0].worktree}/a.txt`), 'the reviewed work is in the tree');
  } finally { await e.close(); }
});

const rel = (at, over = {}) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [], ...over });
const T = (id, over = {}) => ({ id, seq: 10, run_id: 'r1', state: 'done', policy: null, policy_rev: null, depends_on: [], repairs: null, results: rel(20), handoff: { by: 'b1', at: 10 }, lease: null, review: null, integration: null, ...over });
const R = (over = {}) => T('R', { acceptance: { verdict: true }, depends_on: ['W'], handoff: { by: 'rv', at: 11 }, results: rel(21, { checks: [{ kind: 'verdict', executable: true, passed: true }] }), ...over });
const W = (over = {}) => T('W', { policy: M.PLAN, policy_rev: 1, review: { state: 'holds', review_id: 'R' }, integration: { state: 'not_merged' }, worktree: { branch: 'belay/W', path: '/w' }, ...over });
const D = (over = {}) => T('D', { state: 'open', depends_on: ['R'], policy: { build: { worker: 'b2' } }, policy_rev: 1, results: null, handoff: null, ...over });
const byIdOf = (tasks) => new Map(tasks.map((t) => [t.id, t]));

test('what holds a dependent of a review: the merge of the work it judged, and a review that refuted says how to go on', () => {
  const held = [W(), R(), D()];
  assert.deepStrictEqual([BG.depBlock('R', { byId: byIdOf(held) }).code, BG.depBlock('R', { byId: byIdOf(held) }).task], ['dep_not_merged', 'W']);
  assert.strictEqual(ready(D(), byIdOf(held), new Set(['W'])), false, 'the stall reading waits for the same merge');
  const merged = [W({ integration: { state: 'merged', passed: true } }), R(), D()];
  assert.strictEqual(BG.depBlock('R', { byId: byIdOf(merged) }), null);
  assert.strictEqual(ready(D(), byIdOf(merged), new Set(['W', 'R'])), true);
});

test('a review that refuted: the words send the dependent to the review of the fix, never to the refuted work, and name no work it held', () => {
  const no = (detail = {}, over = {}) => R({ state: 'released', results: rel(21, { passed: false, checks: [{ kind: 'verdict', executable: true, passed: false, detail }] }), ...over });
  const text = (rows) => BG.depBlock('R', { byId: byIdOf(rows) }).text;
  const first = text([W({ review: { state: 'refuted', review_id: 'R' } }), no()]);
  assert.match(first, /it refuted W .*depends_on the new review$/, 'no review of a fix yet');
  assert.match(text([W({ review: { state: 'pending', review_id: 'R2' } }), no()]), /depends_on R2$/);
  const two = no({ verdicts: { W: { verdict: 'refuted' }, V: { verdict: 'holds' } } }, { depends_on: ['W', 'V'] });
  assert.match(text([W({ review: { state: 'pending', review_id: 'R2' } }), W({ id: 'V' }), two]), /it refuted W and.*depends_on R2, V$/);
});

test('with no plan that merges, the dependent of a review is cut from the reviewed work\'s branch', () => {
  const plan = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter' };
  const out = due({ runId: 'r1', tasks: [W({ policy: plan }), R(), D()], integrations: [], steps: [] }).filter((c) => c.step === 'build');
  assert.deepStrictEqual(out.map((c) => [c.task_id, c.base_branch]), [['D', 'belay/W']]);
});

test('a review over a work and a task that waits for that work through another review could never start', () => {
  const rows = byIdOf([W({ policy: { integrate: 'on_hold' } }), R({ state: 'open' }), D()]);
  assert.strictEqual(RMW.waitsForMerge((id) => rows.get(id), 'D', 'W'), true);
});
