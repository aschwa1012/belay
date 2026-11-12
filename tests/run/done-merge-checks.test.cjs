'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-merge-checks.test.cjs — the done wake and its record say when the run's merge checks changed. The count is a droppable part of the 206-byte body; a
// removal is never dropped; a run that never changed them reads exactly as before. The record carries "merge checks changed N times" and the last reason.

const { test } = require('node:test');
const assert = require('node:assert');
const DS = require('../../src/run/done-summary.cjs');
const L = require('../../src/core/merge-checks-log.cjs');

const base = (over = {}) => ({ works: 3, planned_works: 3, merged: { total: 3, planned: 3, follow_ups: 0, other: 0, via_fix: 0, via_conflict_fix: 0 }, follow_ups: [], fix_tasks: { fix: 1, conflict: 0 }, reviews: { held: 3, refuted: 1, unjudged: 0 },
  should_fix_open: { findings: 0, tasks: [] }, not_merged: [], agents: { builders: 3, reviewers: 3, spawned: 6 }, workers_cost_usd: 4.2, plan_merges: true, ...over });
const OPTS = { own: 'belay/integrate/some-run', sha: '01234567', checks: 'checks passed', integrates: true, ref: 'abc123' };
const ev = (over) => ({ old: [], new: [], role: 'orchestrator', by: 'orchestrator@r', removed: [], initial: false, reason: null, at: 1, ...over });

test('a run that never changed its checks reads exactly as before', () => {
  const s = DS.summaryOf({ runId: 'r', all: [], byId: new Map(), tasks: [], integrates: true, extra: { merge_checks: L.doneNote([ev({ initial: true })]) } });
  assert.ok(!('merge_checks' in s));
  assert.ok(!/Merge checks/.test(DS.textOf(base(), OPTS)));
});

test('the record says "merge checks changed N times during the run" with the last reason, and counts what was removed', () => {
  const note = L.doneNote([ev({ initial: true, role: 'operator' }), ev({ removed: ['node --test b'], reason: 'b is retired' }), ev({ reason: 'added c' })]);
  assert.strictEqual(note.changes, 2);
  assert.strictEqual(note.removed, 1);
  assert.match(note.text, /^merge checks changed 2 times during the run, 1 removed; last reason: added c$/);
  const s = DS.summaryOf({ runId: 'r', all: [], byId: new Map(), tasks: [], integrates: true, extra: { merge_checks: note } });
  assert.deepStrictEqual([s.merge_checks.changes, s.merge_checks.removed, s.merge_checks.note], [2, 1, note.text]);
  assert.strictEqual(L.doneNote([ev({ initial: true })]), null);
});

test('the count is the first part the line drops, with the pointer; a removal is never dropped', () => {
  const small = { merged: { total: 1, planned: 1, follow_ups: 0, other: 0, via_fix: 0, via_conflict_fix: 0 }, fix_tasks: { fix: 0, conflict: 0 }, reviews: { held: 1, refuted: 0, unjudged: 0 }, agents: { builders: 1, reviewers: 1, spawned: 2 } };
  const t = DS.textOf(base({ ...small, merge_checks: { changes: 2, removed: 0 } }), OPTS);
  assert.ok(t.includes(' Merge checks changed 2x.'), t);
  assert.ok(!DS.textOf(base(small), OPTS).includes('Merge checks'), 'no change, no mention');
  // squeeze the line until the count has to go: it goes before the branch, and the pointer says the line lost a fact
  const squeezed = DS.textOf(base({ merge_checks: { changes: 2, removed: 0 }, not_merged: Array.from({ length: 6 }, (_, i) => ({ id: `failed-${i}-0000000000000000`, why: 'failed' })) }), { ...OPTS, own: 'belay/integrate/a-rather-long-run-name-for-the-line' });
  assert.ok(Buffer.byteLength(squeezed) <= 206, squeezed);
  if (!squeezed.includes('Merge checks changed')) assert.match(squeezed, / See status last_done #abc123\.$/);
  const removed = DS.textOf(base({ merge_checks: { changes: 2, removed: 1 } }), OPTS);
  assert.ok(removed.includes(' Merge checks removed 1.'), removed);
  assert.ok(!removed.includes('Merge checks changed'), 'a removal replaces the droppable count');
});

test('the worst case still fits with a removal: 99 of everything, a removal count, in the 206-byte body, and the removal stays', () => {
  const reasons = ['conflict', 'failed', 'cancelled', 'no plan', 'abandoned'];
  for (const per of [99, 999]) {
    const not_merged = reasons.flatMap((why) => Array.from({ length: per }, (_, i) => ({ id: `${why}-${i}-0000000000000000`, why })));
    const s = base({ works: per, planned_works: per, merged: { total: per, planned: per, follow_ups: 0, other: 0, via_fix: per, via_conflict_fix: per }, fix_tasks: { fix: per, conflict: per }, reviews: { held: per, refuted: per, unjudged: per },
      should_fix_open: { findings: per, tasks: Array.from({ length: per }, (_, i) => `sf-${i}-00000000000000`) }, not_merged, agents: { builders: per, reviewers: per, spawned: per }, workers_cost_usd: 1234.56, merge_checks: { changes: per, removed: per } });
    for (const integrates of [true, false]) {
      const text = DS.textOf(s, { ...OPTS, integrates, finished: per });
      assert.ok(Buffer.byteLength(text) <= 206, `${per} ${integrates}: ${Buffer.byteLength(text)} bytes: ${text}`);
      assert.ok(text.includes(` Merge checks removed ${per}.`), text);
      assert.ok(text.includes(` Unmerged ${per * 5} (`) && text.includes(` Should-fix ${per} on ${per}.`) && text.includes(` Halted ${per}.`), text);
      assert.ok(text.endsWith(' See status last_done #abc123.'), text);
    }
  }
});

test('extraOf reads the receipts once when the wake is sent, and a failed read is named, not read as no change', async () => {
  const msg = (o) => JSON.stringify({ old: [], new: [], role: 'orchestrator', by: 'orchestrator@r', removed: [], ...o });
  const events = [{ message: msg({ initial: true, role: 'operator' }), written_at: 1 }, { message: msg({ removed: ['x'], reason: 'r1' }), written_at: 2 }];
  const core = { worker: { list: async () => ({ workers: [] }) }, run: { get: async () => ({ epochs: [{ ended_at: null, written_at: 0 }] }) }, memory: { events: async () => ({ events }) } };
  const extra = await DS.extraOf(core, 'r');
  assert.deepStrictEqual([extra.merge_checks.changes, extra.merge_checks.removed], [1, 1]);
  // a later life (an ended row, then a live one at 10) does not inherit the earlier life's changes
  const later = { ...core, run: { get: async () => ({ epochs: [{ ended_at: null, written_at: 0 }, { ended_at: 5, written_at: 5 }, { ended_at: null, written_at: 10 }] }) } };
  assert.strictEqual((await DS.extraOf(later, 'r')).merge_checks, null);
  const bad = await DS.extraOf({ worker: core.worker, memory: { events: async () => { throw new Error('no'); } } }, 'r');
  assert.ok(bad.missing.includes('merge_checks'));
});
