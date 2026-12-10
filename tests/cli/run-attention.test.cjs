'use strict';
require('../helpers/tmp.cjs');
// The "needs a look" line at the end of `belay run`: escalations and exceptions from the receipt's wakes.

const { test } = require('node:test');
const assert = require('node:assert');

const { attentionBlock, attentionLine, turnErrorWorkers, redHeadOf } = require('../../src/cli/run-attention.cjs');
const { renderText } = require('../../src/cli/run-render.cjs');

test('an escalation and an exception are counted and named in the line, which the run render prints', () => {
  const a = attentionBlock({ wakes: [{ exception: 'E8', event: 'evaluated', task_id: 'links' }, { exception: 'escalation', event: 'x', task_id: 'toc' }] });
  assert.deepStrictEqual([a.escalations, a.exceptions], [1, 1]);
  assert.match(attentionLine(a), /^needs a look: 1 escalation \(toc\), 1 exception \(E8 links\)/);
  const base = { run_id: 'r', orchestrator: { pid: 1, session_id: 's', turns: 1, exit_code: 0 }, ended_by: 'x', receipt_path: null };
  assert.match(renderText({ ...base, attention: a }), /\nneeds a look: 1 escalation/);
});

test('a clean run, a park and the pre-close check print no line', () => {
  const wakes = [{ exception: null, event: 'stalled' }, { exception: 'E10', event: 'paused' }, { exception: 'E10', event: 'pre_close' }];
  assert.strictEqual(attentionLine(attentionBlock({ wakes })), null);
  assert.strictEqual(attentionLine(attentionBlock({ wakes: [] })), null);
});

test('a run that ends on a red head says so, naming the blamed task; a later green merge clears it', async () => {
  const red = { id: 'i1', run_id: 'r', state: 'evaluated', passed: false, began_seq: 1, task_ids: ['w1'], head_sha: 'b', base_sha: 'a', into_branch: 'belay/integrate/r', checks: [{ task_ids: ['w1'], passed: false }] };
  const tasks = [{ id: 'w1', run_id: 'r', state: 'done' }];
  const core = (integrations) => ({ task: { list: async () => ({ tasks }) }, integration: { list: async () => ({ integrations }) } });
  const head = await redHeadOf(core([red]), 'r');
  assert.strictEqual(head.integration, 'i1');
  assert.match(attentionLine(attentionBlock({ wakes: [], redHead: head })), /^needs a look: the run ended on a red head \(task w1\)/);
  assert.strictEqual(await redHeadOf(core([red, { ...red, id: 'i2', began_seq: 2, passed: true, head_sha: 'c', base_sha: 'b' }]), 'r'), null);
  // A merge that passed on a check of its own, with the failed check never run again, is still red.
  const argv = ['npm', 'test'];
  const failed = { ...red, checks: [{ argv, task_ids: ['w1'], passed: false }] };
  const hand = { ...red, id: 'i2', began_seq: 2, passed: true, head_sha: 'c', base_sha: 'b', checks: [{ argv: ['true'], source: 'integrate', passed: true }] };
  assert.strictEqual((await redHeadOf(core([failed, hand]), 'r')).task, 'w1');
  assert.strictEqual(await redHeadOf(core([failed, { ...hand, checks: [{ argv, task_ids: ['w1'], passed: true }] }]), 'r'), null);
});

test('workers whose latest turn failed are counted and named, at most three', async () => {
  const a = attentionBlock({ wakes: [], turnErrors: ['a', 'b', 'c', 'd'] });
  assert.strictEqual(a.turn_errors, 4);
  assert.match(attentionLine(a), /^needs a look: 4 workers whose last turn failed \(a, b, c and 1 more\); the detail is in the receipt's wakes and attention/);
  const core = { worker: { list: async () => ({ workers: [{ run_id: 'r', task_id: 'ok', turn_error: null }] }) } };
  assert.deepStrictEqual(await turnErrorWorkers(core, 'r'), []); // a clean turn (turn_error null) adds nothing
});
