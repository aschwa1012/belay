'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// lean-task-list.test.cjs — the orchestrator's task_list (with and without task_ids) does not repeat, on every row, the plan, the search
// lines, the environment facts of the checks or the run's fix caps; the caps are stated once, the review block is one compact form, and
// view debug is still the core's row. Pure: rows are built in lean-fixture.cjs, no store.

const test = require('node:test');
const assert = require('node:assert');
const V = require('../../src/mcp/views.cjs');
const { nine, task, reviewBlock } = require('./lean-fixture.cjs');

const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
const run = async () => ({ tasks: nine() });

// Measured on this fixture before the change (the same call through the same views, nine tasks): list 5428 bytes, task_ids of all nine 13327.
const BEFORE = { list: 5428, detail: 13327 };
// The nine now carry a fix round (f4's refutation and its fix, the field fix_round): the listing pin moved from 80 percent of BEFORE.list (4342 bytes) to 4800 bytes (operator, 2026-11-15). The detail pin is unchanged.
const LIST_PIN = 4800;

test('a nine-task listing is at most 4800 bytes (88 percent) and a nine-task detail read at most 75 percent of the bytes they were', async () => {
  const list = await V.viewed('task_list', {}, run);
  const detail = await V.viewed('task_list', { task_ids: nine().map((t) => t.id) }, run);
  assert.ok(bytes(list) <= LIST_PIN, `list ${bytes(list)} of ${BEFORE.list}, pinned at ${LIST_PIN}`);
  assert.ok(bytes(detail) <= BEFORE.detail * 0.75, `detail ${bytes(detail)} of ${BEFORE.detail}`);
});

test('no row repeats the plan, the search lines, the environment facts or the run caps', async () => {
  for (const ids of [undefined, nine().map((t) => t.id)]) {
    const out = await V.viewed('task_list', ids ? { task_ids: ids } : {}, run);
    assert.strictEqual(out.tasks.length, 9);
    for (const t of out.tasks) {
      for (const k of ['policy_rev', 'policy_made', 'memory_queries']) assert.ok(!(k in t), `${t.id} has no ${k}`);
      assert.ok(!t.policy || typeof t.policy === 'string', t.id + ': at most the short tag, never the whole plan');
      for (const k of ['env', 'env_fp', 'env_changed']) assert.ok(!(t.results && k in t.results), `${t.id} results has no ${k}`);
      if (t.review && typeof t.review === 'object') for (const k of ['rounds', 'rounds_left', 'fix_hard_cap_left', 'fix_rounds_used', 'max_fix_rounds', 'fix_hard_cap', 'fix_hard_cap_source', 'max_conflict_rounds', 'conflict_rounds_left', 'conflict_rounds_used', 'review_id']) assert.ok(!(k in t.review), `${t.id} review has no ${k}`);
    }
    assert.deepStrictEqual(out.run_caps, { max_fix_rounds: 2, fix_hard_cap: 5, fix_hard_cap_source: 'default', max_conflict_rounds: 3 }, 'the run caps once');
  }
});

test('what the orchestrator acts on stays: id, state, integration, review as one compact form, findings in the detail hand-back', async () => {
  const list = await V.viewed('task_list', {}, run);
  assert.deepStrictEqual(list.tasks.find((t) => t.id === 'f1'), { id: 'f1', state: 'done', merged: true, review: 'holds' }, 'a finished, merged task holding its review is one short row');
  const f1 = (await V.viewed('task_list', { task_ids: ['f1'] }, run)).tasks[0];
  assert.deepStrictEqual([f1.id, f1.state, f1.integration.state, f1.worktree.branch], ['f1', 'done', 'merged', 'belay/f1']);
  assert.deepStrictEqual(f1.review, { state: 'holds', id: 'f1-r', fix: '0/2, hard cap 5 (5 left under it)', conflict: '0/3', follow_ups_left: 3 });
  assert.strictEqual(list.tasks.find((t) => t.id === 'f4').review.fix, '1/2, hard cap 5 (4 left under it)');
  const one = await V.viewed('task_list', { task_ids: ['f1-r'] }, run);
  assert.strictEqual(one.tasks[0].handoff.result.findings[0].title, 'retry caps are not documented');
  assert.strictEqual(one.tasks[0].handoff.result.verdict, 'holds');
});

test('rows of runs whose caps differ each keep their own, and a field the core adds to the review block passes through', async () => {
  const a = task('a', { review: { ...reviewBlock('holds', 'a-r', 0), follow_ups: [{ id: 'a-fu', state: 'open' }], new_core_field: 7 } });
  const b = task('b', { review: { ...reviewBlock('refuted', 'b-r', 2), max_fix_rounds: 4, fix_hard_cap: 9 } });
  const out = await V.viewed('task_list', {}, async () => ({ tasks: [a, b] }));
  assert.ok(!('run_caps' in out), 'differing caps are not stated as the run\'s');
  assert.strictEqual(out.tasks[0].caps.fix_hard_cap, 5);
  assert.strictEqual(out.tasks[1].caps.fix_hard_cap, 9);
  assert.strictEqual(out.tasks[1].review.fix, '2/4, hard cap 9 (3 left under it)');
  assert.deepStrictEqual(out.tasks[0].review.follow_ups, [{ id: 'a-fu', state: 'open' }]);
  assert.strictEqual(out.tasks[0].review.new_core_field, 7);
});

test('view debug is the core\'s row untouched, with the plan, the search lines and the whole review block', async () => {
  const answer = { tasks: nine() };
  assert.strictEqual(await V.viewed('task_list', { view: 'debug' }, async () => answer), answer);
  const [one] = (await V.viewed('task_list', { view: 'debug', task_ids: ['f1'] }, async () => answer)).tasks;
  assert.ok(one.policy && one.memory_queries && one.review.fix_hard_cap === 5 && one.results.env);
});
