'use strict';
require('../helpers/tmp.cjs');
// policy-hold-with-blocking.test.cjs — a review that holds and lists a blocking finding is no verdict (core/verdict.cjs): the reviewer is asked once, with the reason, and a second
// one wakes the orchestrator with that reason. Real core, executor and watcher (policy-matrix-env.cjs).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const F = (severity, title) => ({ severity, clause: 'a', title });
const CLASH = { verdict: 'holds', summary: 'fine but', findings: [F('Blocking', 'loses the last row'), F('note', 'a nit')] };

test('a hold with a blocking finding is sent back to the reviewer once with the finding named, and merges nothing', async () => {
  const e = await M.env({ label: 'hold-blocking' });
  try {
    const { task } = await M.workDone(e, 'w');
    const review = await e.orch.task.create({ spec: 'review w', depends_on: [task.id], acceptance: { verdict: true } });
    const row = await M.handBack(e, 'judge-w', review, CLASH);
    assert.deepStrictEqual([row.state, row.results.executable], ['released', false]);
    assert.deepStrictEqual(await e.poll(), [], 'not a wake yet');
    const given = [];
    const x = e.exec({ assignFor: (stepCore) => async (a) => { given.push(a); return stepCore.task.assign(a); } });
    assert.deepStrictEqual((await x.tick()).steps.map((s) => [s.step, s.task_id, s.outcome]), [['reask', review.id, 'done']], 'asked again, and no merge');
    assert.match(given[0].prompt, /loses the last row.*Hand back refuted/);
    const again = await M.handBackLeased(e, review.id, CLASH);
    assert.strictEqual(again.results.executable, false);
    const w = M.expectOne(await e.poll(), { exception: 'E5', field: 'none', task_id: review.id, trigger: await M.tref(e, review.id), key: `${review.id}@${await M.evaluatedAt(e, review.id)}` });
    assert.match(w.text, /held with a blocking finding/, w.text);
  } finally { await e.close(); }
});

test('a fresh reviewer that takes the review over is given the finding to check, and after a missing verdict the reason', async () => {
  const FR = require('../../src/run/fresh-reviewer.cjs');
  const row = (detail) => ({ id: 'R', spec: 'review w', results: { checks: [{ kind: 'verdict', executable: false, passed: false, detail }] } });
  const clash = row({ reason: 'x', form: { contradicted: ['W'], finding: '[blocking] loses the "last" row' } });
  assert.match(FR.uncounted(clash), /listed a blocking finding.*"\[blocking\] loses the 'last' row"\. Check it yourself/);
  assert.match(await FR.promptFor({}, clash), /loses the 'last' row/, 'the relaunch of a dead reviewer says it too');
  assert.match(FR.uncounted(row({ reason: 'no verdict given' })), /not counted because: "no verdict given"/);
  assert.strictEqual(FR.uncounted({ id: 'R', results: null }), '');
});

test('over several tasks: a held task with a blocking finding is named, and one that concerns a refuted task is no contradiction', async () => {
  const e = await M.env({ label: 'hold-blocking-many' });
  try {
    const [a, b] = [(await M.workDone(e, 'a', { create: { files_owned: ['a.txt'] } })).task.id, (await M.workDone(e, 'b', { create: { files_owned: ['b.txt'] } })).task.id];
    const judge = async (n, result) => {
      const r = await e.orch.task.create({ spec: `review ${n}`, depends_on: [a, b], acceptance: { verdict: true } });
      const c = (await M.handBack(e, `judge-${n}`, r, { summary: 's', ...result })).results.checks.find((k) => k.kind === 'verdict');
      return [c.executable, c.detail.form ? c.detail.form.contradicted : null];
    };
    const of = (va, vb) => ({ [a]: va, [b]: vb });
    const holds = { verdict: 'holds' }, refuted = { verdict: 'refuted', findings: [F('blocking', 'wrong')] };
    assert.deepStrictEqual(await judge(1, { verdicts: of({ ...holds, findings: [F('blocking', 'x')] }, refuted) }), [false, [a]]);
    assert.deepStrictEqual(await judge(2, { verdicts: of(holds, refuted), findings: [{ ...F('blocking', 'x'), file: 'a.txt' }] }), [false, [a]], 'beside the map, for the held task only');
    assert.deepStrictEqual(await judge(3, { verdicts: of(holds, refuted), findings: [F('blocking', 'names no file')] }), [true, null], 'the refuted task\'s fix carries it');
    assert.deepStrictEqual(await judge(4, { verdicts: of(holds, { ...holds, findings: [F('should-fix', 'later')] }) }), [true, null]);
  } finally { await e.close(); }
});
