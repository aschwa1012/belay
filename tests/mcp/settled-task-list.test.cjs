'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// settled-task-list.test.cjs — the orchestrator's default task_list shows a finished task as one short row, bounds the long text of a row
// that still needs a look, and on a long run leaves the oldest finished rows out by id, only when that brings the answer under the budget.
// Pure: no store.

const test = require('node:test');
const assert = require('node:assert');
const V = require('../../src/mcp/views.cjs');
const { task } = require('./lean-fixture.cjs');

const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
const LONG = 'Change the thing in src/foo.cjs so that the widget reports its state correctly. '.repeat(20);
const finished = (n, from = 0) => Array.from({ length: n }, (_, i) => task(`t${String(from + i).padStart(3, '0')}`));
const open = (n, from = 0) => Array.from({ length: n }, (_, i) => task(`o${String(from + i).padStart(3, '0')}`, { state: 'open', spec: LONG, integration: null, review: null, results: null, handoff: null, depends_on: i ? [`o${String(from + i - 1).padStart(3, '0')}`] : [] }));
const list = (tasks) => V.viewed('task_list', {}, async () => ({ tasks }));

test('a finished task is one short row; task_ids still gives it whole', async () => {
  const rows = [...finished(40), ...open(1)];
  const out = await list(rows);
  assert.deepStrictEqual(out.tasks[0], { id: 't000', state: 'done', merged: true, review: 'holds' });
  assert.ok(out.tasks.find((t) => t.id === 'o000').spec_head.length <= 40, 'a spec head is cut to 40 characters');
  const [whole] = (await V.viewed('task_list', { task_ids: ['t000'] }, async () => ({ tasks: rows }))).tasks;
  assert.ok(whole.handoff && whole.results.checks);
});

test('a task that needs a look is not shortened to a row: a refuted review, a failing check, an unmerged branch', async () => {
  const rows = [task('a', { review: { ...task('a').review, state: 'refuted' } }), task('b', { results: { ...task('b').results, passed: false } }), task('c', { integration: null })];
  const out = await list(rows);
  for (const t of out.tasks) assert.ok(t.spec_head, `${t.id} keeps its whole row`);
  assert.ok(!('settled' in out));
});

test('a finished task that had a fix round is one short row too, but not while its fix is open or its review does not hold', async () => {
  const { nine, reviewBlock } = require('./lean-fixture.cjs');
  const rowOf = async (review, fixState) => (await list(nine().map((t) => (t.id === 'f4' ? { ...t, review: reviewBlock(review, 'f4-r2', 1) } : t.id === 'f4-fix' ? { ...t, state: fixState } : t)))).tasks.find((t) => t.id === 'f4');
  assert.deepStrictEqual(await rowOf('holds', 'done'), { id: 'f4', state: 'done', merged: true, review: 'holds' });
  assert.ok((await rowOf('holds', 'released')).fix_round, 'a fix still open');
  assert.ok((await rowOf('refuted', 'done')).fix_round, 'a refutation that stands');
});

test('a finished task whose work changes instruction files says how many on its short row', async () => {
  const out = await list([task('a', { results: { ...task('a').results, instruction_files: { paths: ['CLAUDE.md', '.mcp.json'], count: 2 } } })]);
  assert.deepStrictEqual(out.tasks[0], { id: 'a', state: 'done', merged: true, review: 'holds', instruction_files: 2 });
});

test('40 tasks of a mixed run are well under 10 KB', async () => {
  const out = await list([...finished(12), ...open(28)]);
  assert.ok(bytes(out) < 8000, `${bytes(out)} bytes`);
});

test('a long run leaves the oldest finished rows out by id, and every one is one task_ids call away', async () => {
  const rows = [...finished(400), ...open(5)];
  const out = await list(rows);
  const gone = out.settled_left_out;
  assert.ok(bytes(out) < 10 * 1024, `${bytes(out)} bytes`);
  assert.ok(gone.count > 0 && gone.ids.length === gone.count && gone.ids[0] === 't000');
  const shown = new Set(out.tasks.map((t) => t.id));
  assert.ok(rows.every((t) => shown.has(t.id) || gone.ids.includes(t.id)), 'every task is shown or named');
  const back = await V.viewed('task_list', { task_ids: gone.ids.slice(0, 3) }, async () => ({ tasks: rows }));
  assert.deepStrictEqual(back.tasks.map((t) => t.id), gone.ids.slice(0, 3));
});

test('when finished rows are not enough, old rows that need a look become stubs; no row is dropped and the newest stay whole', async () => {
  const out = await list([...finished(10), ...open(150)]);
  assert.ok(!out.settled_left_out && out.tasks.length === 160, 'leaving finished rows out cannot reach the budget, so none is dropped');
  assert.ok(bytes(out) < 12 * 1024, `${bytes(out)} bytes`);
  assert.deepStrictEqual(out.tasks.find((t) => t.id === 'o000'), { id: 'o000', state: 'open', stub: true });
  assert.ok(out.tasks.find((t) => t.id === 'o149').spec_head, 'the newest row is whole');
});

test('stubs go first to rows blocked by a dependency, then open ones, and last to released rows, oldest first in each kind', () => {
  const S = require('../../src/mcp/views-settled.cjs');
  const row = (id, state, extra = {}) => ({ id, state, spec_head: LONG.slice(0, 60), ...extra });
  const tasks = [row('rel-0', 'released', { handoff: { by: 'w', fields: ['summary'] } }), row('open-0', 'open'), row('dep-0', 'open', { depends_on: ['x'], blocked_by: { for: 'build', code: 'dep_not_done' } }), row('dep-1', 'open', { depends_on: ['x'], blocked_by: { for: 'build', code: 'dep_not_done' } })];
  const one = (t) => JSON.stringify(S.collapse({ tasks: [t] }).tasks[0]).length;
  const budget = tasks.reduce((n, t) => n + one(t), 0) - 20; // one stub is enough
  const out = S.collapse({ tasks }, { budget });
  assert.deepStrictEqual(out.tasks.filter((t) => t.stub).map((t) => t.id), ['dep-0']);
  assert.ok(out.tasks.find((t) => t.id === 'rel-0').handoff, 'a released row is whole');
});
