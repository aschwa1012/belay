'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// views-run-scope.test.cjs — the orchestrator's task_list and status list its own run: a store holding two earlier runs (20 tasks and
// 5 workers each) and a current run of 10 tasks answers about the current run only. A task named by id, and view debug, still reach
// every run. Pure: rows are built here, no store.

const test = require('node:test');
const assert = require('node:assert');
const V = require('../../src/mcp/views.cjs');

const RUNS = ['run-old-1', 'run-old-2', 'run-now'];
const SPEC = 'Add the retry module with its tests. '.repeat(6);
const tasks = [];
for (const r of RUNS) for (let i = 0; i < (r === 'run-now' ? 10 : 20); i++) {
  tasks.push({ rev: 2, id: `${r}-t${i}`, run_id: r, spec: SPEC, state: 'done', depends_on: [], files_owned: [`${r}/${i}.js`], written_at: 1, written_by: 'orchestrator' });
}
tasks.push({ rev: 1, id: 'no-run-t', spec: SPEC, state: 'open', depends_on: [] }); // a row with no run_id stays
const workers = [];
for (const r of RUNS) for (let i = 0; i < 5; i++) workers.push({ worker_id: `${r}-w${i}`, run_id: r, pid_alive: false });
workers.push({ worker_id: 'no-run-w', pid_alive: false });

const listRun = async () => ({ tasks: tasks.map((t) => ({ ...t })) });
const statusRun = async () => ({ verdict: 'alive', workers: workers.map((w) => ({ ...w })) });
const facts = { runId: 'run-now' };

test('the compact task_list names only this run\'s tasks (and a row with no run) and is under 12,000 bytes', async () => {
  const out = await V.viewed('task_list', {}, listRun, facts);
  const ids = out.tasks.map((t) => t.id);
  assert.deepStrictEqual(ids.filter((id) => id !== 'no-run-t').sort(), tasks.filter((t) => t.run_id === 'run-now').map((t) => t.id).sort());
  assert.strictEqual(ids.length, 11);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) < 12000, String(Buffer.byteLength(JSON.stringify(out))));
});

test('a state filter is scoped the same way, and an adapter that does not know its run lists everything', async () => {
  const out = await V.viewed('task_list', { states: ['done'] }, listRun, facts);
  assert.ok(out.tasks.every((t) => t.id.startsWith('run-now') || t.id === 'no-run-t'));
  const all = await V.viewed('task_list', {}, listRun, null);
  assert.strictEqual(all.tasks.length, tasks.length);
});

test('task_ids reaches a task of an earlier run, and view debug is the core\'s whole answer', async () => {
  const want = 'run-old-1-t3';
  const one = await V.viewed('task_list', { task_ids: [want] }, listRun, facts);
  assert.deepStrictEqual(one.tasks.map((t) => t.id), [want]);
  const dbg = await V.viewed('task_list', { view: 'debug' }, listRun, facts);
  assert.strictEqual(dbg.tasks.length, tasks.length);
  const dbgIds = await V.viewed('task_list', { view: 'debug', task_ids: [want] }, listRun, facts);
  assert.deepStrictEqual(dbgIds.tasks.map((t) => t.id), [want]);
});

test('status lists this run\'s workers (and a row with no run) and view debug is whole', async () => {
  const out = await V.viewed('status', {}, statusRun, facts);
  assert.deepStrictEqual(out.workers.map((w) => w.worker_id).sort(), [...Array(5).keys()].map((i) => `run-now-w${i}`).concat('no-run-w').sort());
  const dbg = await V.viewed('status', { view: 'debug' }, statusRun, facts);
  assert.strictEqual(dbg.workers.length, workers.length);
});
