'use strict';
require('../helpers/tmp.cjs');
// The E8 wake on done work names only exits that lift it there: each one is accepted by the real core and lifts the halt,
// and the wake does not say worker_restart or task_assign (a restart lifts nothing there and the core refuses the assign).
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const EX = require('../../src/run/explain.cjs');
const WF = require('../../src/run/wake-fit.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const test = guarded(nodeTest);
const ACT_OF = { fix: 'fix_from_review', review: 'new_review', amend_plan: 'amend_plan' };
const stopAs = (e, id, by) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'stopped', stopped_by: by, session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });

// The plan's reviewer was stopped by the orchestrator; the review step on done work fails.
for (const [name, by] of [['e8-done-stopped', 'orchestrator'], ['e8-done-unrecorded', null]]) C.SEEDS[name] = { kind: 'E8', run: async (e) => { const { task } = await M.workDone(e, 'u'); await e.worker('rv'); await stopAs(e, 'rv', by); await e.tick(); return { root: task.id, origin: task.id }; } };

C.SEEDS['e8-done-merged'] = C.SEEDS['E8/done-merged']; // a red merged head, its fix_checks builder stopped: the root is done and merged
for (const seed of ['e8-done-stopped', 'e8-done-unrecorded', 'e8-done-merged']) test(`${seed}: the E8 wake on done work names no restart or assign, and every exit it names lifts the halt`, async () => {
  const e = await M.env({ label: `${seed}-wake` });
  let text;
  try {
    const c = await C.SEEDS[seed].run(e);
    const w = (await e.poll()).filter((x) => x.exception === 'E8' && x.task_id === c.root);
    assert.strictEqual(w.length, 1);
    text = w[0].text;
  } finally { await e.close(); }
  assert.doesNotMatch(text, /worker_restart/);
  const merged = seed === 'e8-done-merged'; // a failed fix_checks: the amend retakes nothing there, so it is not named; the repair made by hand is (failed-step-exits.test.cjs does it)
  if (merged) assert.match(text, /field fix_checks\. (Step fix_checks failed: )?stopped by orchestrator; lifted by task_create repairs, then task_assign/);
  else assert.doesNotMatch(text, /task_assign/);
  assert.ok(Buffer.byteLength(text) <= WF.CAP, text);
  const { halt, acts } = await C.observeAll(seed, ['amend_plan', 'fix_from_review', 'new_review']);
  const named = EX.liftsOf(halt).filter((x) => ACT_OF[x]);
  assert.ok(named.length >= (merged ? 0 : 2), `exits named: ${named}`); // the repair by hand is no act of this list
  for (const n of named) {
    assert.ok(acts[ACT_OF[n]].accepted && acts[ACT_OF[n]].lifted, `${n} named by "${text}" does not lift it: ${JSON.stringify(acts[ACT_OF[n]])}`);
  }
  assert[merged ? 'doesNotMatch' : 'match'](text, /plan amend/);
  assert[merged ? 'doesNotMatch' : 'match'](text, /a review/); // a review that holds moves nothing after a failed fix_checks
});

test('a kill on done work is told the same way, with the id whole inside the cap', () => {
  const id = 'a'.repeat(36);
  const w = PW.wakeOf({ exception: 'E8', task_id: id, trigger: { table: 'task', id, seq: 6 }, field: 'review', seq: 1, key: 'k', detail: { step: 'review', error: "reviewer rv killed by an operator's command; task_assign the task (worker_restart first to keep this worker); belay does not undo a kill", lift: 'lifted by plan amend, or a review' } });
  assert.doesNotMatch(w.text, /worker_restart|task_assign/);
  assert.match(w.text, /killed by an operator's command; lifted by plan amend, or a review/);
  assert.ok(Buffer.byteLength(w.text) <= WF.CAP, w.text);
  assert.ok(w.text.includes(id));
});

test('a 64-character task id keeps the longest lift words whole', () => {
  const id = 'a'.repeat(64);
  const lift = 'lifted by plan amend, a fix_from_review, or a review';
  const w = PW.wakeOf({ exception: 'E8', task_id: id, trigger: { table: 'task', id: `${id}-review`, seq: 6 }, field: 'review', seq: 1, key: 'k', detail: { step: 'review', error: 'reviewer rv stopped by orchestrator; task_assign the task (worker_restart first to keep this worker); belay does not undo that', lift } });
  assert.ok(w.text.includes(lift), w.text);
  assert.ok(w.text.includes(id));
  assert.ok(Buffer.byteLength(w.text) <= WF.CAP, w.text);
});
