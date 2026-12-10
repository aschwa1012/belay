'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// done-merge-checks.test.cjs — the done wake and its record say when the run's merge checks changed. The count is a droppable part of the 206-byte body; a
// removal is never dropped; a run that never changed them reads exactly as before. The record carries "merge checks changed N times" and the last reason.

const { test } = require('node:test');
const assert = require('node:assert');
const DS = require('../../src/run/done-summary.cjs');
const L = require('../../src/core/merge-checks-log.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const DR = require('../../src/run/done-report.cjs');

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

// ---- done-claimed-step: a finished run is held from its done wake by nothing the executor can still do. due() lists a step ... ----
{
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const own = `belay/integrate/${RUN}`;
const res = { trigger: 'release', executable: true, passed: true, checks: [], evaluated_at: 5 };
const A = { id: 'A', seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, handoff: { by: 'b1', at: 4 }, review: { review_id: 'RA', state: 'holds' }, integration: { state: 'merged', passed: true, checks_passed: true }, results: res };
const RA = { id: 'RA', seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: null, lease: null, acceptance: { verdict: true }, handoff: { by: 'rv' }, results: { ...res, checks: [{ kind: 'verdict', executable: true, passed: true }] } };
const F = { id: 'A-fix-1', seq: 12, written_by: 'orchestrator', written_at: 200, acted_by: null, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: 'A', lease: null, acceptance: { commands: [] }, handoff: { by: 'b1', at: 6 }, integration: { state: 'merged', passed: true, checks_passed: true }, results: res };
const red = { id: 'i1', seq: 9, run_id: RUN, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: own, task_ids: ['A'], checks: [{ passed: false, argv: ['npm', 'test'] }], head_sha: 'aaaaaaaaaaaa' };
const green = { id: 'i2', seq: 12, run_id: RUN, state: 'evaluated', passed: true, acted_by: null, into_branch: own, task_ids: ['A-fix-1'], head_sha: 'bbbbbbbbbbbb' }; // names the fix, never A itself
const claim = (outcome) => ({ seq: 1, run_id: RUN, task_id: 'A', step: 'fix_checks', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 9, outcome, error: outcome === 'exception' ? 'the task could not be assigned: E_FILES_OVERLAP' : null, at: 100, finished_at: 101 });
const snap = (steps) => ({ runId: RUN, tasks: [A, RA, F], integrations: [red, green], steps, rounds: { caps: require('../../src/run/policy-rounds.cjs').capsOf({}) } });

test('B: due() lists the answered fix_checks, and the done wake does not wait for it', () => {
  const s = snap([claim('exception')]);
  const { due } = require('../../src/run/policy-exec.cjs');
  assert.deepStrictEqual(due({ runId: RUN, tasks: s.tasks, integrations: s.integrations, steps: s.steps, rounds: s.rounds }).map((c) => c.step), ['fix_checks'], 'the premise: due() still lists it');
  const ex = PW.derive(s);
  assert.strictEqual(PW.haltedIds(ex, s.tasks).size, 0, 'the premise: the orchestrator\'s fix answered the halt');
  const d = doneOf(s, ex);
  assert.ok(d, 'done');
  assert.strictEqual(d.key, 'i2@bbbbbbbb#1d9d29', 'the newest integration id, its head sha (8), and a hash of the three task ids');
});

test('B: a fix_checks nobody has claimed is still work due, and a claim in flight still holds the done wake', () => {
  assert.strictEqual(doneOf(snap([]), PW.derive(snap([]))), null, 'no claim: the executor will take it');
  assert.strictEqual(doneOf(snap([claim('started')]), []), null, 'a claim in flight');
});
}

// ---- done-unreviewed-fix: a fix the orchestrator merged by hand with no review of its own is named wherever the run says what ... ----
{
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
}
