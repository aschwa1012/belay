'use strict';
// A task whose own checks passed on a merged head is not "passed" while a check on that head did not finish: the fact reads null with the unfinished
// names, and a real failure of its own stays false. Pure functions over rows.

require('../helpers/tmp.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const IS = require('../../src/core/integration-state.cjs');
const IC = require('../../src/core/integration-checks.cjs');

const own = { argv: ['node', 'own'], task_ids: ['X'], passed: true, exit_code: 0 };
const slow = { argv: ['npm', 'test'], task_ids: [], source: 'integrate', run_level: true, passed: null, not_finished: true, timed_out: true };
const rowOf = (checks) => ({ id: 'i1', into_branch: 'belay/integrate/r1', written_at: 10, state: 'evaluated', head_sha: 'h', task_ids: ['X'], merged: [{ task_id: 'X', covers: ['X'] }], checks, passed: IC.headPassed(checks) });
const task = { id: 'X', state: 'done', worktree: { branch: 'belay/X' }, results: { evaluated_at: 5 } };

test('own check passed, run-level check unfinished: not passed, the unfinished one named', () => {
  const f = IS.ofTask(task, [rowOf([own, slow])]);
  assert.strictEqual(f.state, 'merged');
  assert.strictEqual(f.passed, null);
  assert.deepStrictEqual(f.checks_unfinished.length, 1);
});

test('own check passed and every check finished: passed', () => {
  assert.strictEqual(IS.ofTask(task, [rowOf([own])]).passed, true);
});

test('own check failed with another unfinished: still failed', () => {
  assert.strictEqual(IS.ofTask(task, [rowOf([{ ...own, passed: false, exit_code: 1 }, slow])]).passed, false);
});
