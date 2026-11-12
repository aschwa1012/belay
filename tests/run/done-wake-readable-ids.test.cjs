'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-wake-readable-ids.test.cjs — task ids that belay derives from their work (<work>-fix-N, <work>-review ...) run to 64 characters and share long
// starts. The done wake line must stay inside its 206-byte body and never write two tasks under one name.

const { test } = require('node:test');
const assert = require('node:assert');
const DS = require('../../src/run/done-summary.cjs');

const SUMMARY = (ids) => ({ works: 40, planned_works: 40, merged: { total: 40, planned: 30, follow_ups: 5, other: 5, via_fix: 3, via_conflict_fix: 2 }, follow_ups: [], fix_tasks: { fix: 7, conflict: 2 }, reviews: { held: 40, refuted: 3, unjudged: 0 },
  should_fix_open: { findings: 0, tasks: [] }, not_merged: ids.map((id) => ({ id, why: 'no plan' })), agents: { builders: 9, reviewers: 4, spawned: 14 }, workers_cost_usd: 12.5, plan_merges: true });
const OPTS = { own: 'belay/integrate/a-long-run-name-here', sha: '01234567', checks: 'checks passed', integrates: true, ref: 'abc123' };

test('64-character derived ids sharing a 56-character start: the line fits and no two ids are written alike', () => {
  const start = 'billing-export-pipeline-for-the-quarterly-statements-job';
  assert.strictEqual(start.length, 56);
  const ids = [`${start}-fix-1`, `${start}-fix-2`, `${start}-review`, `${start}-fol`];
  for (const id of ids) assert.ok(id.length <= 64, id);
  const text = DS.textOf(SUMMARY(ids), OPTS);
  assert.ok(Buffer.byteLength(text) <= 206, `${Buffer.byteLength(text)} bytes: ${text}`);
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) {
    const parts = shown[1].split(', ');
    assert.strictEqual(new Set(parts).size, parts.length, 'never two equal names: ' + text);
    assert.ok(parts.every((p) => ids.some((id) => id.startsWith(p.replace(/ \+\d+$/, '')))), 'each shown name is an id or a prefix of one: ' + text);
  }
  assert.match(text, /Unmerged 4 /, 'the count of what is not merged is never dropped');
});

test('uuid-prefixed derived ids (42 characters): same guarantees', () => {
  const u = '0b6f4a9e-3c1d-4f7a-9e2b-8d5c6a7f1e30';
  const ids = [`${u}-fix-1`, `${u}-fix-2`, `${u}-review`];
  const text = DS.textOf(SUMMARY(ids), OPTS);
  assert.ok(Buffer.byteLength(text) <= 206, text);
  const shown = /Ids: unmerged ([^.]*)\./.exec(text);
  if (shown) { const parts = shown[1].split(', '); assert.strictEqual(new Set(parts).size, parts.length, text); }
});
