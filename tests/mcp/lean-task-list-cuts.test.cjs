'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// lean-task-list-cuts.test.cjs — the second cut of the orchestrator's task_list: the checkpoint, the author, a run id equal to the run's,
// holds_files false, a passing check's detail on a done row, and a plan tag every row shares, are left out; one review shape in every answer.

const test = require('node:test');
const assert = require('node:assert');
const V = require('../../src/mcp/views.cjs');
const { task, nine } = require('./lean-fixture.cjs');

const FAILED = { kind: 'command', argv: ['npm', 'test'], executable: true, exit_code: 1, ms: 40, passed: false, detail: { cwd: 'C:/w', stdout_tail: 'not ok 3 - the retry test', timed_out: false } };

test('a detail read of a done task drops the checkpoint, the author, the run id of this run and holds_files false, and slims passing checks', async () => {
  const rows = [task('d1', { results: { evaluated_at: 7, executable: true, passed: false, trigger: 'release', checks: [{ kind: 'command', argv: ['npm', 'test'], executable: true, exit_code: 0, ms: 900, passed: true, detail: { cwd: 'C:/w', stdout_bytes: 9 } }, FAILED, { kind: 'files_within_owned', executable: true, passed: true, ms: 20, detail: { changed: ['a.js'], head_sha: 'h' } }] } })];
  const out = await V.viewed('task_list', { task_ids: ['d1'] }, async () => ({ tasks: rows }), { runId: 'run-1' });
  const t = out.tasks[0];
  for (const k of ['last_checkpoint_id', 'last_checkpoint_at', 'written_by', 'holds_files', 'run_id']) assert.ok(!(k in t), `${k} is left out`);
  const [pass, fail, own] = t.results.checks;
  assert.deepStrictEqual(pass, { kind: 'command', command: 'npm test', passed: true, ms: 900 });
  assert.deepStrictEqual(own, { kind: 'files_within_owned', executable: true, passed: true, ms: 20, detail: { head_sha: 'h' } });
  assert.strictEqual(fail.detail.stdout_tail, 'not ok 3 - the retry test', 'a failing check keeps its detail');
  const other = await V.viewed('task_list', { task_ids: ['d1'] }, async () => ({ tasks: rows }), { runId: 'run-2' });
  assert.strictEqual(other.tasks[0].run_id, 'run-1', 'a run id that is not the run\'s stays');
});

test('a plan tag every row carries is stated once as plan; rows with different plans keep their own', async () => {
  const works = ['p1', 'p2', 'p3'].map((id) => task(id, { integration: null })); // not merged: a finished, merged task is a short row with no plan
  const out = await V.viewed('task_list', {}, async () => ({ tasks: works }));
  assert.ok(out.plan && out.tasks.every((t) => !('policy' in t)), out.plan);
  const mixed = await V.viewed('task_list', {}, async () => ({ tasks: nine() }));
  assert.ok(!('plan' in mixed) && mixed.tasks.some((t) => t.policy), 'the nine have works with a plan and reviews with none');
  const one = await V.viewed('task_list', {}, async () => ({ tasks: [task('solo', { integration: null })] }));
  assert.ok(!('plan' in one) && typeof one.tasks[0].policy === 'string', 'one row keeps its tag');
});

test('the review block has one shape in task_list, task_evaluate, task_assign and task_cancel', async () => {
  const t = task('s1', { review: { state: 'refuted', review_id: 's1-r', rounds: 1, rounds_left: 1, fix_rounds_used: 1, max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_left: 4, fix_hard_cap_source: 'default', conflict_rounds_used: 0, max_conflict_rounds: 3, conflict_rounds_left: 3 } });
  const want = { state: 'refuted', id: 's1-r', fix: '1/2, hard cap 5 (4 left under it)', conflict: '0/3' };
  assert.deepStrictEqual((await V.viewed('task_list', {}, async () => ({ tasks: [t] }))).tasks[0].review, want);
  assert.deepStrictEqual((await V.viewed('task_evaluate', { task_id: 's1' }, async () => t)).review, want);
  assert.deepStrictEqual((await V.viewed('task_assign', { task_id: 's1', worker_id: 'w' }, async () => ({ task: t, new_lease: { id: 'l' } }))).task.review, want);
  assert.deepStrictEqual((await V.viewed('task_cancel', { task_id: 's1' }, async () => ({ task: t }))).task.review, want);
});

test('a fix round on a work row: the refutation as reviewers hand it back, the fix, and what they cost in bytes', async () => {
  const { nine: fixRound } = require('./lean-fixture.cjs');
  const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
  const list = await V.viewed('task_list', {}, async () => ({ tasks: fixRound() }));
  const detail = await V.viewed('task_list', { task_ids: ['f4'] }, async () => ({ tasks: fixRound() }));
  for (const out of [list, detail]) {
    const fr = out.tasks.find((t) => t.id === 'f4').fix_round;
    assert.strictEqual(fr.refuted.review, 'f4-r');
    assert.match(fr.refuted.summary, /cap is not enforced/);
    assert.ok(fr.refuted.findings[0].note.startsWith('lib/retry.js:41 the retry cap is read from the wrong key'), JSON.stringify(fr.refuted.findings[0]));
    assert.strictEqual(fr.fix.id, 'f4-fix');
    assert.ok(bytes(fr) <= 700, `fix_round ${bytes(fr)} bytes`);
    assert.ok(out.tasks.filter((t) => t.fix_round).length === 1, 'only the work with a fix has the field');
  }
});
