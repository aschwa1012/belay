'use strict';
require('../helpers/tmp.cjs');
// amend-halts.test.cjs — an amend after which a halt still stands on the task's work says which (src/mcp/amend-halts.cjs). The real core, git and executor; the
// orchestrator's task_create through createCompose, as the adapter makes it.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('../run/policy-matrix-env.cjs');
const F = require('../run/follow-up-tree-env.cjs');
const { SEEDS } = require('../run/explain-cells.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');

const test = guarded(nodeTest);
const nextMs = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
// `answers`: core reads the test answers instead of the store.
const composeOf = (e, answers = {}) => createCompose({ callCore: async (m, a) => { if (answers[m]) return answers[m]; const [ns, fn] = m.split('.'); return e.orch[ns][fn](a); }, manager: () => null, runId: M.RUN });
const inEnv = async (label, fn) => { const e = await M.env({ label }); try { await fn(e); } finally { await e.close(); } };

test('amending the parent of a halted follow-up names the follow-up; amending the follow-up lifts the halt and says nothing', () => inEnv('amend-halts', async (e) => {
  const { root: fu } = await SEEDS['escalation/done-follow-up'].run(e);
  const parent = (await M.rowOf(e, fu)).follows_up.root;
  const c = composeOf(e);
  const amend = async (id) => { await nextMs(); return c.create({ id, amend: true, policy: F.PLAN }); };

  const wrong = await amend(parent);
  assert.strictEqual(wrong.id, parent, 'the amend is written all the same');
  assert.ok(String(wrong.still_halted).includes(`lifted no halt; still halted: ${fu} (escalation`), String(wrong.still_halted));

  assert.strictEqual((await amend(fu)).still_halted, undefined);
  assert.strictEqual((await amend(parent)).still_halted, undefined, 'nothing stands halted any more');
}));

test('an amend that lifts one halt names the related task that stays halted, and does not say it lifted none', () => inEnv('amend-halts-one', async (e) => {
  const { root: fu } = await SEEDS['escalation/done-follow-up'].run(e);
  const parent = (await M.rowOf(e, fu)).follows_up.root;
  const review = await e.orch.task.create({ spec: 'a second look', depends_on: [parent], acceptance: { verdict: true } });
  await M.handBack(e, 'judge-2', review, { verdict: 'holds', summary: 's', findings: [], escalate: { kind: 'question', reason: 'is this wanted?' } }); // filed under the parent
  await nextMs();
  const said = String((await composeOf(e).create({ id: fu, amend: true, policy: F.PLAN })).still_halted);
  assert.ok(said.includes(`lifted escalation on ${fu}; still halted: ${parent} (escalation from ${review.id}`), said);
}));

test('an acceptance amend that leaves the task\'s own halt standing names that task', () => inEnv('amend-halts-own', async (e) => {
  const { root } = await SEEDS['E1/open'].run(e); // its build is the orchestrator's: only a re-assign or a cancel lifts it
  await nextMs();
  const said = String((await composeOf(e).create({ id: root, amend: true, acceptance: M.PASS })).still_halted);
  assert.ok(said.includes(`still halted: ${root} (E1`), said);
}));

test('a halt that stands after a plan amend of its task is not said to be lifted by a plan amend', () => inEnv('amend-halts-loop', async (e) => {
  const { root } = await SEEDS['E7/done'].run(e);
  await nextMs();
  const c = composeOf(e, { 'policy.revisions': { revisions: [], truncated: false } }); // no version is known, so the amend reads as lifting nothing
  const said = String((await c.create({ id: root, amend: true, policy: M.PLAN })).still_halted);
  assert.ok(said.includes(`still halted: ${root} (E7; lifted by a review)`), said);
}));

test('an E1 on finished work is no halt to name', () => inEnv('amend-halts-finished', async (e) => {
  const PLAN = M.without(M.PLAN, 're_review');
  const { task } = await M.workDone(e, 'n', { plan: PLAN });
  await M.reviewed(e, task, 'n', 'refuted');
  await e.tick();
  const fix = M.fixesOf(e, task.id)[0].id;
  await M.handBackLeased(e, fix);
  assert.ok((await e.poll()).some((w) => w.exception === 'E1' && w.task_id === task.id), 'the plan has no re_review for the fix');
  await nextMs();
  assert.strictEqual((await composeOf(e).create({ id: fix, amend: true, policy: PLAN })).still_halted, undefined);
}));
