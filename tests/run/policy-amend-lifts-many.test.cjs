'use strict';
require('../helpers/tmp.cjs');
// policy-amend-lifts-many.test.cjs — a plan amend lifts the halt that the verdict of ONE review over several tasks made, as it lifts one of a review of its own.
// The real core, executor and watcher.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const haltedNow = async (e) => { await e.poll(); return [...await M.halted(e)].sort(); };

test('an E2 of one review over two works: an amend of one work lifts that work\'s halt and leaves the other\'s', async () => {
  const e = await M.env({ label: 'amend-lifts-many', attach: { max_fix_rounds: 0 } });
  try {
    const a = (await M.workDone(e, 'a')).task.id, b = (await M.workDone(e, 'b')).task.id;
    const review = await e.orch.task.create({ spec: 'review both', depends_on: [a, b], acceptance: { verdict: true } });
    await M.handBack(e, 'judge', review, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'x', note: 'wrong' }] });
    assert.deepStrictEqual(await haltedNow(e), [a, b].sort());
    await e.orch.task.create({ id: a, amend: true, policy: M.PLAN });
    assert.deepStrictEqual(await haltedNow(e), [b]);
  } finally { await e.close(); }
});
