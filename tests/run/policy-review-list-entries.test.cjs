'use strict';
require('../helpers/tmp.cjs');
// policy-review-list-entries.test.cjs — which entry of a plan's review list a review belongs to. A reviewer a step spawned is replaced from ITS entry, never from entry 0; a label
// whose reviewer is a worker another entry already has a review from ends the entry in an exception, never in a supersede that leaves one review for two entries.
// The core is the scripted stand-in of policy-multi-env.cjs; the executor and the plan steps are the real ones.

const test = require('node:test');
const assert = require('node:assert');
const { due } = require('../../src/run/policy-exec.cjs');
const { task, by, work, idle, store, rel, review } = require('./policy-multi-env.cjs');

const LIST = (...entries) => ({ review: entries, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' });
const mk = (seq, over) => ({ seq, run_id: 'r1', policy_rev: 1, trigger_seq: 0, error: null, ...over });

test('the re-review of a spawned reviewer is backed by the entry that spawned it, never by entry 0', () => {
  const plan = LIST({ worker: 'rv1' }, { spawn: { agent_type: 'security-reviewer' } });
  const R1 = { ...review('R1', 'W', { rv: 'rev-1234' }), policy_made: true };
  const F = task('F', { state: 'done', repairs: 'W', depends_on: ['W'], answers: ['R1'], handoff: by('b1'), results: rel(), acted_by: 'policy' });
  const W = work('W', { state: 'refuted', review_id: 'R1', rounds_left: 1 }, { policy: plan, policy_rev: 1 });
  const steps = [mk(1, { task_id: 'W', step: 'review', trigger_table: 'run', trigger_id: 'W|review|1@1', outcome: 'done', row_ref: 'task:R1', worker_id: null })];
  const rr = due({ runId: 'r1', tasks: [W, R1, F], steps, integrations: [] }).find((c) => c.step === 're_review');
  assert.deepStrictEqual(rr.review, { spawn: { agent_type: 'security-reviewer' } });
  const none = due({ runId: 'r1', tasks: [W, R1, F], steps: [], integrations: [] }).find((c) => c.step === 're_review');
  assert.strictEqual(none.review, undefined, 'with no record of which entry made it, no entry is guessed');
});

test('a plan with one entry in its list is backed by that entry whoever the reviewer is', () => {
  const PP = require('../../src/run/review-panel.cjs');
  assert.deepStrictEqual(PP.entryOf({ review: { worker: 'rv1' } }, [], [], 'anyone'), { worker: 'rv1' });
  assert.deepStrictEqual(PP.entryOf({ review: [{ worker: 'rv1' }, { worker: 'rv2' }] }, [], [], 'rv2'), { worker: 'rv2' }, 'a listed worker, also with no step record');
});

// A label's reviewer is known only at the step. When it is a worker another entry already has a review from, the entry ends in an exception that says so.
test('an entry whose share label resolves to a worker another entry names ends in an exception, not a supersede', async () => {
  const R0 = task('R0', { state: 'leased', depends_on: ['W'], acceptance: { verdict: true }, policy_made: true, lease: { id: 'LR0', holder: 'rvS', expired: false } });
  const steps = [
    mk(1, { task_id: 'W', step: 'review', trigger_table: 'run', trigger_id: 'W|review|0@1', outcome: 'done', row_ref: 'task:R0', worker_id: 'rvS', share: null }),
    mk(2, { task_id: 'A', step: 'review', trigger_table: 'task', trigger_id: 'A', trigger_seq: 7, outcome: 'done', row_ref: 'task:RA', worker_id: 'rvS', share: 'L' }),
  ];
  const s = store({ tasks: [work('W', null, { policy: LIST({ worker: 'rvS' }, { spawn: { agent_type: 'reviewer' }, share: 'L' }), handoff: by('b1'), worktree: { path: 'C:/wt/W' } }), R0], workers: [idle('b1'), idle('rvS')], steps });
  const out = await s.exec().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.task_id, x.outcome]), [['review', 'W', 'exception']]);
  assert.match(s.exceptions()[0].error, /entry 1 resolves to rvS, who already reviews W as R0 for another entry/);
  assert.strictEqual(s.tasks.filter((t) => t.acceptance && t.acceptance.verdict === true && t.depends_on.includes('W')).length, 1, 'no second review was made');
});
