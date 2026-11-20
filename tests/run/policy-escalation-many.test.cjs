'use strict';
require('../helpers/tmp.cjs');
// policy-escalation-many.test.cjs — a reviewer's escalation over SEVERAL tasks is filed under each judged work (one wake per work, its key carrying the work's id),
// as a one-task review's is, so an amend of a judged work's plan lifts that work's escalation and the halt covers each work, not the review.
const { test } = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1';
const plan = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const work = (id, seq, rev = 1) => ({ id, seq, run_id: RUN, state: 'done', policy: plan, policy_rev: rev, depends_on: [], handoff: { by: 'b', at: 1 }, results: rel(2), review: null, integration: null });
const review = (deps, extra = {}) => ({ id: 'R', seq: 9, run_id: RUN, state: 'done', acceptance: { verdict: true }, depends_on: deps, handoff: { by: 'rv', at: 50, result: { escalate: { kind: 'scope', reason: 'cannot judge B' } } }, results: { ...rel(60), checks: [{ kind: 'verdict', passed: true }] }, ...extra });
const snapOf = (deps, over = {}) => ({ runId: RUN, tasks: [work('A', 1), work('B', 2), review(deps)], integrations: [], steps: [], failures: [], ...over });
const esc = (snap) => PW.derive(snap).filter((e) => e.exception === 'escalation');

test('a review over two tasks files its escalation under each judged work, one key per work', () => {
  const out = esc(snapOf(['A', 'B']));
  assert.deepStrictEqual(out.map((e) => e.task_id).sort(), ['A', 'B']);
  assert.strictEqual(new Set(out.map((e) => e.uid)).size, 2);
  assert.ok(out.every((e) => e.key.endsWith(`!${e.task_id}`) && e.trigger.id === 'R'));
  assert.deepStrictEqual([...PW.haltedIds(out, snapOf(['A', 'B']).tasks)].sort().filter((id) => id !== 'R'), ['A', 'B']);
});

test('an amend of one judged work\'s plan lifts that work\'s escalation only', () => {
  const revisions = [{ id: 'A', seq: 1, policy_rev: 1 }, { id: 'A', seq: 20, policy_rev: 2 }, { id: 'B', seq: 2, policy_rev: 1 }];
  const snap = snapOf(['A', 'B'], { revisions });
  snap.tasks[0] = work('A', 20, 2);
  const out = esc(snap);
  assert.strictEqual(out.find((e) => e.task_id === 'A').lifted, true);
  assert.ok(!out.find((e) => e.task_id === 'B').lifted);
});

test('a review over one task is unchanged: filed under its work with the plain key', () => {
  const out = esc(snapOf(['A']));
  assert.deepStrictEqual(out.map((e) => [e.task_id, e.key]), [['A', 'R@50']]);
});

// The same review with a plan of its own (a `policy` naming a review step): it is not skipped by derive, and was filed under the review itself before.
test('a several-task review with its own plan files its escalation under each judged work, and an amend lifts that work only', () => {
  const own = (snap) => { snap.tasks[2] = { ...snap.tasks[2], policy: plan, policy_rev: 1 }; return snap; };
  const out = esc(own(snapOf(['A', 'B'])));
  assert.deepStrictEqual(out.map((e) => e.task_id).sort(), ['A', 'B']); // not 'R'
  assert.deepStrictEqual(out.map((e) => e.key).sort(), ['R@50!A', 'R@50!B']);
  const revisions = [{ id: 'A', seq: 1, policy_rev: 1 }, { id: 'A', seq: 20, policy_rev: 2 }, { id: 'B', seq: 2, policy_rev: 1 }];
  const snap = own(snapOf(['A', 'B'], { revisions }));
  snap.tasks[0] = work('A', 20, 2);
  const lifted = esc(snap);
  assert.strictEqual(lifted.find((e) => e.task_id === 'A').lifted, true);
  assert.ok(!lifted.find((e) => e.task_id === 'B').lifted);
});
