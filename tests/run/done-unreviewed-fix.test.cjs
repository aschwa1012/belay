'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-unreviewed-fix.test.cjs — a fix the orchestrator merged by hand with no review of its own is named wherever the run says what it merged:
// the closing report's line for the work says so and does not count the work clean, and the 206-byte done body keeps "Unreviewed fix N." at the worst case.

const { test } = require('node:test');
const assert = require('node:assert');
const DS = require('../../src/run/done-summary.cjs');
const DR = require('../../src/run/done-report.cjs');

const base = (over = {}) => ({ works: 3, planned_works: 3, merged: { total: 3, planned: 3, follow_ups: 0, other: 0, via_fix: 0, via_conflict_fix: 0 }, follow_ups: [], fix_tasks: { fix: 1, conflict: 0 }, reviews: { held: 3, refuted: 1, unjudged: 0 },
  should_fix_open: { findings: 0, tasks: [] }, not_merged: [], agents: { builders: 3, reviewers: 3, spawned: 6 }, workers_cost_usd: 4.2, plan_merges: true, ...over });
const OPTS = { own: 'belay/integrate/some-run', sha: '01234567', checks: 'checks passed', integrates: true, ref: 'abc123' };

test('S2: the worst case with unreviewed fixes still fits the 206-byte body, and every count stays', () => {
  const reasons = ['conflict', 'failed', 'cancelled', 'no plan', 'abandoned'];
  for (const per of [99, 999]) {
    const not_merged = reasons.flatMap((why) => Array.from({ length: per }, (_, i) => ({ id: `${why}-${i}-0000000000000000`, why })));
    const s = base({ works: per, planned_works: per, merged: { total: per, planned: per, follow_ups: 0, other: 0, via_fix: per, via_conflict_fix: per }, fix_tasks: { fix: per, conflict: per }, reviews: { held: per, refuted: per, unjudged: per },
      should_fix_open: { findings: per, tasks: Array.from({ length: per }, (_, i) => `sf-${i}-00000000000000`) }, not_merged, agents: { builders: per, reviewers: per, spawned: per }, workers_cost_usd: 1234.56, merge_checks: { changes: per, removed: per },
      unreviewed_fixes: Array.from({ length: per }, (_, i) => `uf-${i}`) });
    for (const integrates of [true, false]) {
      const text = DS.textOf(s, { ...OPTS, integrates, finished: per });
      assert.ok(Buffer.byteLength(text) <= 206, `${per} ${integrates}: ${Buffer.byteLength(text)} bytes: ${text}`);
      assert.ok(text.includes(` Unreviewed fix ${per}.`) && text.includes(` Merge checks removed ${per}.`) && text.includes(` Should-fix ${per} on ${per}.`) && text.includes(` Halted ${per}.`), text);
      assert.ok(text.includes(` Unmerged ${per * 5}`), text);
      assert.ok(text.endsWith(' See status last_done #abc123.'), 'a line that dropped a fact points at the record: ' + text);
    }
  }
  // Without the extra fact the line is as it was: the split of the unmerged by reason is kept.
  const plain = DS.textOf(base({ not_merged: [{ id: 'a', why: 'failed' }] }), OPTS);
  assert.ok(plain.includes(' Unmerged 1 (failed 1).'), plain);
});

test('S1: the closing report names a fix merged by hand with no review of its own on the work\'s line, and the work is not a clean merge', () => {
  const X = { id: 'X', state: 'done', run_id: 'r', depends_on: [], integration: { state: 'merged' }, seq: 1, review: { state: 'pending', review_id: 'R1', unreviewed_fix: 'F' } };
  const F = { id: 'F', state: 'done', run_id: 'r', repairs: 'X', depends_on: ['X'], integration: { state: 'merged' }, seq: 3 };
  const R1 = { id: 'R1', state: 'done', run_id: 'r', depends_on: ['X'], acceptance: { verdict: true }, seq: 2, handoff: { by: 'rv' }, results: { executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
  const all = [X, F, R1];
  const report = (unreviewed) => DR.reportOf({ summary: { not_merged: [], should_fix_open: { findings: 0 }, workers_cost_usd: null, ...(unreviewed ? { unreviewed_fixes: ['F'] } : {}) }, runId: 'r', all, byId: new Map(all.map((t) => [t.id, t])), tasks: all, shouldFix: [], newest: null, own: 'belay/integrate/r', steps: [] });
  const line = report(true).works.find((w) => w.id === 'X');
  assert.ok(line, JSON.stringify(report(true).works));
  assert.match(line.reviews, /held by rv/);
  assert.match(line.reviews, /fix F merged with no review of its own/);
  assert.doesNotMatch(report(false).works.find((w) => w.id === 'X').reviews, /no review of its own/, 'no unreviewed fix, no mention');
});
