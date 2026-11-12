'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// review-list-floor-table.test.cjs — the floor under a plan that lists reviewers: the work is held for a merge (build-gate.cjs mergeBlock) and counted done (done-wake.cjs) only when
// as many DIFFERENT reviewers hold it as the plan lists, whatever the step claims say. A case table over the rows alone; a single object, or a list of one, is unchanged.

const { test } = require('node:test');
const assert = require('node:assert');
const BG = require('../../src/run/build-gate.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');

const RUN = 'r1';
const rel = { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] };
const plan = (review) => ({ review, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' });
const W = (review, over = {}) => ({ id: 'W', seq: 10, run_id: RUN, state: 'done', policy: plan(review), policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: 'R1', state: 'holds' }, integration: null, results: { ...rel, checks: [] }, ...over });
// A review of `of`: held by `by` (or a pending/cancelled one).
const R = (id, of, by, over = {}) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: rel, handoff: { by, at: 1 }, ...over });
const FIX = { id: 'F', seq: 12, run_id: RUN, state: 'done', policy: null, depends_on: ['W'], repairs: 'W', lease: null, acceptance: { commands: [] }, results: { ...rel, checks: [] }, handoff: { by: 'b1' } };
const TWO = [{ worker: 'rv1' }, { worker: 'rv2' }];
const THREE = [...TWO, { worker: 'rv3' }];
// A review that refuted (judged, not holding), and one over two tasks whose own verdicts differ per task.
const REF = (id, of, by) => R(id, of, by, { state: 'released', results: { ...rel, passed: false, evaluated_at: 3, checks: [{ kind: 'verdict', executable: true, passed: false }] } });
const MULTI = (id, by, verdicts) => R(id, 'W', by, { depends_on: ['W', 'W2'], state: 'released', results: { ...rel, passed: false, evaluated_at: 5, checks: [{ kind: 'verdict', executable: true, passed: false, detail: { verdicts } }] } });
// A follow-up of W worked in W's tree, carrying the findings of rv1 and rv2 (so those two re-check it), under a plan of three.
const FU = { id: 'FU', seq: 13, run_id: RUN, state: 'done', policy: null, acted_by: 'policy', depends_on: ['W'], repairs: null, follows_up: { task_id: 'W', review_id: 'R1', review_ids: ['R2'], root: 'W' }, worktree: { inherited_from: 1 }, lease: null, acceptance: { commands: [] }, review: { review_id: 'F1', state: 'holds' }, integration: null, results: { ...rel, checks: [] }, handoff: { by: 'b1' } };
const code = (w, others) => {
  const tasks = [w, ...others];
  return BG.mergeBlock(w, { byId: new Map(tasks.map((t) => [t.id, t])), runId: RUN });
};

// [name, the plan's review, the other rows, the answer: null (open) or the code]
const TABLE = [
  ['two different reviewers hold it', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2')], null],
  ['one review only', TWO, [R('R1', 'W', 'rv1')], 'reviews_short'],
  ['two reviews by ONE worker', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv1')], 'reviews_short'],
  ['the second review was cancelled', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2', { state: 'cancelled' })], 'reviews_short'],
  ['the second review has not answered', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2', { state: 'leased', results: null, handoff: null })], 'reviews_short'],
  ['the second is a review the orchestrator made, by an unlisted worker: an extra review fills no entry', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv3')], 'reviews_short'],
  ['an unlisted worker reviewed the work as well as both listed ones: three hold', TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2'), R('R3', 'W', 'rv3')], null],
  ['three listed, two hold', [...TWO, { worker: 'rv3' }], [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2')], 'reviews_short'],
  ['three listed, three hold', [...TWO, { worker: 'rv3' }], [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2'), R('R3', 'W', 'rv3')], null],
  ['one held the work, the other refuted it and then held its fix', TWO, [R('R1', 'W', 'rv1'), REF('R2', 'W', 'rv2'), FIX, R('R3', 'F', 'rv2', { results: { ...rel, evaluated_at: 9 } })], null],
  ['a review of a FIX by an unlisted worker does not stand for a missing review of the work', TWO, [R('R1', 'W', 'rv1'), FIX, R('R2', 'F', 'rv3')], 'reviews_short'],
  ['a review of a fix by a LISTED worker who never reviewed the work does not stand for it either', TWO, [R('R1', 'W', 'rv1'), FIX, R('R2', 'F', 'rv2')], 'reviews_short'],
  ['rv1 refuted the work and held its fix, the other entry has nothing, an unlisted worker held the fix', TWO, [REF('R1', 'W', 'rv1'), FIX, R('R2', 'F', 'rv1'), R('R3', 'F', 'rv3')], 'reviews_short'],
  ['a review of two tasks whose verdict for THIS work holds counts, though it refuted the other task', TWO, [R('R1', 'W', 'rv1'), MULTI('M1', 'rv2', { W: { verdict: 'holds', findings: [] }, W2: { verdict: 'refuted', findings: [] } })], null],
  ['a review of two tasks whose verdict for this work refutes does not count', TWO, [R('R1', 'W', 'rv1'), MULTI('M1', 'rv2', { W: { verdict: 'refuted', findings: [] }, W2: { verdict: 'holds', findings: [] } })], 'reviews_short'],
  ['a single object, one review', { worker: 'rv1' }, [R('R1', 'W', 'rv1')], null],
  ['a single object whose review is held by nobody named', { worker: 'rv1' }, [R('R1', 'W', null)], null],
];

for (const [name, review, others, want] of TABLE) {
  test(`merge floor: ${name}`, () => {
    const b = code(W(review), others);
    assert.strictEqual(b ? b.code : null, want, JSON.stringify(b));
    if (want) assert.match(b.text, /lists \d reviewers and only \d different reviewers? holds? it: it still needs a review by rv\d/, 'the refusal names the listed reviewer whose review is missing');
  });
}

test('done: a plan that lists two reviewers is not done on one hold, and is on two', () => {
  const merged = { id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef' };
  const done = (review, others) => doneOf({ runId: RUN, tasks: [W(review, { integration: { state: 'merged' } }), ...others], integrations: [merged], steps: [] });
  assert.strictEqual(done(TWO, [R('R1', 'W', 'rv1')]), null);
  assert.strictEqual(done(TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv1')]), null);
  assert.ok(done(TWO, [R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2')]));
  assert.ok(done({ worker: 'rv1' }, [R('R1', 'W', 'rv1')]), 'a single object is unchanged');
});

test('a merged work reads merged whatever the list says now (a list grown after the merge asks nothing of merged work)', () => {
  const b = code(W(TWO, { integration: { state: 'merged' } }), [R('R1', 'W', 'rv1')]);
  assert.strictEqual(b.code, 'merged');
});

// A follow-up's floor is the number of review steps it is owed (review-panel.cjs shape), not the plan's list: raised by two of three, it is re-checked by those two.
test('a follow-up carrying the findings of two of three listed reviewers merges on the two that re-check it, and is short on one', () => {
  const merged = W(THREE, { integration: { state: 'merged', id: 'i0' } });
  const base = [merged, R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2'), R('R3', 'W', 'rv3')];
  const at = (rows) => { const tasks = [...base, FU, ...rows]; return BG.mergeBlock(FU, { byId: new Map(tasks.map((t) => [t.id, t])), runId: RUN }); };
  assert.notStrictEqual((at([R('F1', 'FU', 'rv1'), R('F2', 'FU', 'rv2')]) || {}).code, 'reviews_short', 'two raisers re-check it: two holds are all the plan makes for it');
  const one = at([R('F1', 'FU', 'rv1')]);
  assert.strictEqual(one.code, 'reviews_short');
  assert.match(one.text, /this follow-up is owed 2 reviews, by rv1, rv2, and only 1 different reviewer holds it: it still needs a review by rv2 \(/, 'what is true of the follow-up, not of the plan (which lists 3)');
});

test('a follow-up with a single raiser under a list is owed one review per listed entry (the floor is the list)', () => {
  const single = { ...FU, follows_up: { task_id: 'W', review_id: 'R1', root: 'W' } };
  const merged = W(THREE, { integration: { state: 'merged', id: 'i0' } });
  const code2 = (fr) => { const t = [merged, R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2'), R('R3', 'W', 'rv3'), single, ...fr]; return (BG.mergeBlock(single, { byId: new Map(t.map((x) => [x.id, x])), runId: RUN }) || {}).code || null; };
  assert.strictEqual(code2([R('F1', 'FU', 'rv1'), R('F2', 'FU', 'rv2')]), 'reviews_short');
  assert.notStrictEqual(code2([R('F1', 'FU', 'rv1'), R('F2', 'FU', 'rv2'), R('F3', 'FU', 'rv3')]), 'reviews_short');
});

// The done wake's floor: the rows below leave nothing due and every review of the work that exists holding, so only the floor keeps the run from being done.
test('done: a listed entry whose review was cancelled keeps the run from being done even when nothing is due and the other review holds', () => {
  const merged = { id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef' };
  const step = (k, ref) => ({ run_id: RUN, seq: 30 + k, step: 'review', task_id: 'W', trigger_table: 'run', trigger_id: `W|review|${k}@1`, trigger_seq: 0, outcome: 'done', row_ref: `task:${ref}`, policy_rev: 1 });
  const snap = (rows) => ({ runId: RUN, tasks: [W(TWO, { integration: { state: 'merged' } }), ...rows], integrations: [merged], steps: [step(0, 'R1'), step(1, 'R2')] });
  assert.ok(doneOf(snap([R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2')])), 'both entries hold: done');
  assert.strictEqual(doneOf(snap([R('R1', 'W', 'rv1'), R('R2', 'W', 'rv2', { state: 'cancelled' })])), null, 'the cancelled entry is no hold: not done');
});

// Only the floor can answer here: rv1 refuted the work, a fix was made and an unlisted worker's review of the FIX holds, so the derived state holds, no step is due, and rv1's entry has no hold.
test('done: a refuted entry whose fix an unlisted worker reviewed is not done, though the derived review state holds and nothing is due', () => {
  const merged = { id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: '0123456789abcdef' };
  const step = (k, ref) => ({ run_id: RUN, seq: 30 + k, step: 'review', task_id: 'W', trigger_table: 'run', trigger_id: `W|review|${k}@1`, trigger_seq: 0, outcome: 'done', row_ref: `task:${ref}`, policy_rev: 1 });
  const fix = { ...FIX, integration: { state: 'merged' }, policy: null, acted_by: 'policy' };
  const rows = (by) => [W(TWO, { integration: { state: 'merged' }, review: { review_id: 'R2', state: 'holds' } }), REF('R1', 'W', 'rv1'), R('R2', 'W', 'rv2'), fix, R('R3', 'F', by, { results: { ...rel, evaluated_at: 9 } })];
  const done = (by) => doneOf({ runId: RUN, tasks: rows(by), integrations: [merged], steps: [step(0, 'R1'), step(1, 'R2')] });
  assert.ok(done('rv1'), 'rv1 re-reviewed its own refutation and holds: done');
  assert.strictEqual(done('rv3'), null, 'an unlisted worker held the fix: rv1\'s entry has no hold');
});

test('the remedy names the listed reviewer whose entry has no review, never the unlisted one that stands beside it (a review by anyone else would loop)', () => {
  const b = code(W(THREE), [R('R1', 'W', 'rv1'), R('R4', 'W', 'rv4')]);
  assert.strictEqual(b.code, 'reviews_short');
  assert.match(b.text, /only 1 different reviewer holds it: it still needs a review by rv2, rv3 \(one by anyone else fills no place\)/);
  assert.doesNotMatch(b.text, /rv4|make the missing review/);
  const spawnOnly = code(W([{ worker: 'rv1' }, { spawn: { agent_type: 'reviewer' } }]), [R('R1', 'W', 'rv1')]);
  assert.match(spawnOnly.text, /it still needs a review by the reviewer its plan spawns/);
  assert.ok(Buffer.byteLength(b.text) < 220, 'the remedy stays short');
});
