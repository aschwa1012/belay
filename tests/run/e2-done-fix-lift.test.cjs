'use strict';
require('../helpers/tmp.cjs');
// Every act the words name must lift the halt in the real core, and every act that lifts it must be named:
// E2 on done work with no declared hard cap (a fix_from_review lifts it), and E8 on done work whose refutation a fix already answers.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const EX = require('../../src/run/explain.cjs');

const test = guarded(nodeTest);
const NAMED = { fix_from_review: 'fix', new_review: 'review' };
const stopAs = (e, id, by) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'stopped', stopped_by: by, session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });
const tick = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };

// A refuted work with its fix done; the re_review step fails (the refuter was stopped): E8 on done work whose refutation a live fix already answers.
C.SEEDS['E8-done-answered'] = { kind: 'E8', run: async (e) => {
  const { task } = await M.workDone(e, 'a');
  const { review, judge } = await M.reviewed(e, task, 'a', 'refuted');
  await e.tick();
  const fix = M.fixesOf(e, task.id)[0].id;
  await M.handBackLeased(e, fix);
  await stopAs(e, judge, 'orchestrator');
  await e.tick();
  return { root: task.id, origin: task.id, review: review.id };
} };

async function cell(seed) {
  const { halt, acts } = await C.observeAll(seed);
  return { halt, acts, named: halt ? EX.liftsOf(halt) : null, observed: Object.entries(acts).filter(([a, v]) => a !== 'amend_plan_origin' && v.accepted && v.lifted).map(([a]) => NAMED[a] || a) };
}

test('E2 on done work with no declared hard cap: fix_from_review lifts it, so the words name it', async () => {
  const { halt, named, observed, acts } = await cell('E2/done-soft');
  assert.ok(halt, 'an E2 halt');
  assert.strictEqual(EX.cellOf(halt), 'E2/self/done');
  assert.ok(named.includes('fix'), `fix not named: ${JSON.stringify(named)}`);
  for (const a of named) assert.ok(observed.includes(a), `named ${a} does not lift`);
  for (const a of observed) assert.ok(named.includes(a), `${a} lifts it and the words do not name it (named ${JSON.stringify(named)}): ${JSON.stringify(acts[a === 'fix' ? 'fix_from_review' : a])}`);
});

test('E2 on done work with a hard cap of 0 does not name a fix', async () => {
  const { halt, named } = await cell('E2/done');
  assert.ok(halt, 'an E2 halt');
  assert.ok(!named.includes('fix'), JSON.stringify(named));
});

test('E8 on done work whose refutation a fix already answers: every act named lifts it', async () => {
  const { halt, named, observed, acts } = await cell('E8-done-answered');
  assert.ok(halt, 'an E8 halt');
  const e = await M.env({ label: 'e8-answered-direct' });
  try {
    const c = await C.SEEDS['E8-done-answered'].run(e);
    await e.poll(); await tick();
    await e.orch.task.fixFromReview({ review_id: c.review });
  } finally { await e.close(); }
  for (const a of named) assert.ok(observed.includes(a), `the words name ${a}, which does not lift it: ${JSON.stringify(acts[a === 'fix' ? 'fix_from_review' : a === 'review' ? 'new_review' : a])}`);
});
