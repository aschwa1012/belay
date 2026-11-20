'use strict';
require('../helpers/tmp.cjs');
// integration.remove of an OLDER integration's tree appends a row for it (core methods-integration.cjs:416), so its
// current row's seq passes the newest's; integration.list keeps `began_seq` for exactly this. Expected: done and its key unchanged by that removal.

const test = require('node:test');
const assert = require('node:assert');
const { doneOf } = require('../../src/run/done-wake.cjs');
const DRD = require('../../src/run/done-read.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (id, of) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' } });
const I = (id, over) => ({ id, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: `${id}-0123456789abcdef`, ...over });
const snap = (ints) => ({ runId: RUN, tasks: [work('A'), review('R-A', 'A')], integrations: ints, steps: [] });

for (const [name, passed0] of [['a red older merge (passed: false)', false], ['a green older merge', true]]) {
  test(`${name}, its tree removed after the newest merged: done stays, with the same key`, () => {
    const before = doneOf(snap([I('i0', { seq: 15, began_seq: 1, passed: passed0, head_sha: 'aaaa0000' }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })]));
    assert.ok(before, 'done before the removal');
    const after = doneOf(snap([I('i0', { seq: 25, began_seq: 1, passed: passed0, head_sha: 'aaaa0000', removed_at: 99 }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })]));
    assert.deepStrictEqual(after && after.key, before.key, `before ${before.key}, after ${after && after.key}`);
    const ints = [I('i0', { seq: 25, began_seq: 1, passed: passed0, head_sha: 'aaaa0000', removed_at: 99 }), I('i1', { seq: 20, began_seq: 2, head_sha: 'bbbb1111' })];
    const report = DRD.derive({ all: snap(ints).tasks, integrations: ints, steps: [] }, { run: { id: RUN }, workers: [], last_done: { workers_cost_usd: 0 } });
    assert.strictEqual(report.head.commit, 'bbbb1111', 'the closing report names the same newest head as the done wake');
  });
}
