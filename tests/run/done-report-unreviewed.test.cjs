'use strict';
require('../helpers/tmp.cjs');
// done-report-unreviewed.test.cjs — a merged work is filed as clean only with at least one review that holds and no tree change; a merge with no review, or
// with a hold whose reviewer changed the tree, is said as it is and goes in the attention tier, so a cut list never drops it silently as "merged clean".

const { test } = require('node:test');
const assert = require('node:assert');
const { doneOf } = require('../../src/run/done-wake.cjs');
const DRD = require('../../src/run/done-read.cjs');

const RUN = 'run-00000000-0000-4000-8000-000000000001';
const OWN = `belay/integrate/${RUN}`;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const uid = (p, i) => `${p}-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
const bytes = (o) => Buffer.byteLength(typeof o === 'string' ? o : JSON.stringify(o));
const work = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: `R-${id}`, state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const verdict = (v, extra = {}) => ({ trigger: 'release', executable: true, evaluated_at: 1, passed: v === 'holds', checks: [{ kind: 'verdict', executable: true, passed: v === 'holds', detail: { verdict: v, summary: 's', findings: [], ...extra } }] });
const review = (id, of, over = {}) => ({ id, seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: [of], repairs: null, lease: null, acceptance: { verdict: true }, results: verdict('holds'), handoff: { by: 'rv' }, ...over });
const snap = (tasks) => ({ runId: RUN, tasks, integrations: [{ id: 'i1', seq: 20, run_id: RUN, state: 'merged', passed: true, into_branch: OWN, head_sha: '0123456789abcdef0123' }], steps: [] });
const reportOf = (s) => {
  void doneOf; // a merge with no review is a state the executor would not leave done; the report is read as the rows stand
  return DRD.derive({ all: s.tasks, integrations: s.integrations, steps: s.steps }, { run: { id: RUN }, workers: [{ run_id: RUN, cost_usd: 0 }], last_done: {} });
};

test('a merged work with no review and one whose holding reviewer changed the tree are said as they are, and listed before the clean merge', () => {
  const r = reportOf(snap([
    work('A'), review('R-A', 'A'),
    work('B', { review: null }),
    work('C'), review('R-C', 'C', { results: verdict('holds', { tree_changed: true }) }),
  ]));
  const by = Object.fromEntries(r.works.map((w) => [w.id, w]));
  assert.deepStrictEqual(by.A, { id: 'A', ended: 'merged', reviews: 'held by rv' });
  assert.deepStrictEqual(by.B, { id: 'B', ended: 'merged', reviews: 'no review' });
  assert.deepStrictEqual(by.C, { id: 'C', ended: 'merged', reviews: 'held by rv (the reviewer changed the tree)' });
  assert.deepStrictEqual(r.works.map((w) => w.id), ['B', 'C', 'A'], 'the two that are not clean come before the clean merge');
});

test('when the list is cut, the unreviewed and tree-changed merges go last-cut: the cut names them as needing attention, never as merged clean', () => {
  const tasks = [];
  for (let i = 0; i < 80; i += 1) { const id = uid('clean', i); tasks.push(work(id), review(`R-${id}`, id, { handoff: { by: 'rv-with-a-longer-worker-name-for-bytes' } })); }
  const ids = [uid('none', 0), uid('moved', 0)];
  tasks.push(work(ids[0], { review: null }));
  tasks.push(work(ids[1]), review(`R-${ids[1]}`, ids[1], { results: verdict('holds', { tree_changed: true }) }));
  const r = reportOf(snap(tasks));
  assert.ok(r.works_more, 'the list was cut');
  const shown = r.works.map((w) => w.id);
  assert.ok(shown.includes(ids[0]) && shown.includes(ids[1]), 'both attention works are inside the cut');
  assert.deepStrictEqual(shown.slice(0, 2).sort(), ids.slice().sort());
  assert.match(r.works_more, /merged clean, reviews held/, 'what is left out is only clean merges, so the label is true');
  assert.ok(bytes(r) <= 7000, `the report stays within its bound (${bytes(r)})`);
});
