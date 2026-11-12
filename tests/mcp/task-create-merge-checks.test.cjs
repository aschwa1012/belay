'use strict';
require('../helpers/tmp.cjs');
// task-create-merge-checks.test.cjs — `merge_checks` on task_create: the run's merge checks, set by the orchestrator through the tool it plans with.
// Alone (no spec) it sets only them; with a task it is set after the task is written; a bad shape is refused before anything is written.

const { test } = require('node:test');
const assert = require('node:assert');
const { createCompose } = require('../../src/mcp/compose.cjs');
const tools = require('../../src/mcp/tools.cjs');

const CMDS = [{ argv: ['node', '--test', 'tests/a.test.cjs'] }];
function harness(failSet = false, ended = false) {
  const calls = [];
  const callCore = async (m, a) => {
    calls.push([m, a]);
    if (m === 'run.get') return { run: { id: 'r', ended_at: ended ? 1 : null } };
    if (m === 'task.create') return { id: 't1', rev: 1, state: 'open', acceptance: { commands: [{ argv: ['x'] }] } };
    if (m === 'run.setMergeChecks') { if (failSet && !a.check_only) throw Object.assign(new Error('run ended'), { code: 'E_ARGS' }); return { run_id: 'r', merge_checks: a.merge_checks, replaced: [] }; }
    throw new Error(`unexpected ${m}`);
  };
  return { c: createCompose({ callCore, manager: () => null }), calls };
}

test('merge_checks alone sets the run list and writes no task', async () => {
  const h = harness();
  const out = await h.c.create({ merge_checks: CMDS });
  assert.deepStrictEqual(out.merge_checks, CMDS);
  assert.deepStrictEqual(h.calls.map(([m]) => m), ['run.setMergeChecks']);
  assert.strictEqual(tools.validateArgs('task_create', { merge_checks: CMDS }, { role: 'orchestrator' }).merge_checks, CMDS, 'the schema accepts it without a spec');
  assert.throws(() => tools.validateArgs('task_create', {}, { role: 'orchestrator' }), /needs spec/);
});

test('with a task: the task is written without the field, then the list is set and returned beside the row', async () => {
  const h = harness();
  const out = await h.c.create({ spec: 'do it', acceptance: { commands: [{ argv: ['x'] }] }, merge_checks: CMDS });
  assert.deepStrictEqual(h.calls.map(([m]) => m), ['run.get', 'run.setMergeChecks', 'task.create', 'run.setMergeChecks']); // the first set is check_only: a refusal comes before the task is written
  assert.strictEqual(h.calls[1][1].check_only, true);
  assert.ok(!('merge_checks' in h.calls[0][1]), 'the core task.create never sees it');
  assert.deepStrictEqual([out.id, out.merge_checks], ['t1', CMDS]);
});

test('a bad shape or an ended run is refused before the task is written; a set that fails after it is an error naming the task', async () => {
  const h = harness();
  await assert.rejects(h.c.create({ spec: 's', merge_checks: [{ argv: [] }] }), (e) => e.code === 'E_ARGS' && /task_create: merge_checks/.test(e.message));
  assert.strictEqual(h.calls.length, 0);
  const done = harness(false, true);
  await assert.rejects(done.c.create({ spec: 's', merge_checks: CMDS }), (e) => e.code === 'E_ARGS' && /run has ended; nothing was written/.test(e.message));
  assert.deepStrictEqual(done.calls.map(([m]) => m), ['run.get'], 'an ended run: no task is written');
  const f = harness(true);
  await assert.rejects(f.c.create({ spec: 's', merge_checks: CMDS }), (e) => e.code === 'E_ARGS' && /^task_create: the task t1 was written but merge_checks was not set \(run ended\)/.test(e.message) && e.detail.written === 't1');
});
