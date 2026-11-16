'use strict';
require('../helpers/tmp.cjs');
// gate-facts-real.test.cjs — what the orchestrator reads in task_list's blocked_by for a halted task, through the real adapter (the fake executable stands in for
// Claude Code; no real session starts). The words come from src/run/explain.cjs, built for the exception and the task's state; the store is seeded by the real core,
// executor and watcher of the policy matrix (a done work, handed back with an escalation and held by its review, so the plan's merge waits on the halt).

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const M = require('../run/policy-matrix-env.cjs');
const C = require('../run/explain-cells.cjs');
const EX = require('../../src/run/explain.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for the event'); await new Promise((r) => setTimeout(r, 50)); } };

// Seed with the matrix env, then leave its store to the adapter: its owner stops, its folder stays until the adapter's teardown.
async function rig(t, seed, after = async () => {}) {
  const e = await M.env({ label: `gate-${seed}`.replace('/', '-') });
  const made = await C.SEEDS[seed].run(e);
  await after(e, made);
  const data = `${e.dir}/data`;
  for (const c of e.workers.values()) await c.close();
  await e.op.close();
  await e.orch.shutdownOwner(); await e.orch.close();
  const ad = launch({ role: 'orchestrator', run: M.RUN, data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, e.dir));
  await ad.initialize();
  return { ad, made };
}
const rowOf = async (ad, id) => until(async () => { const r = (await ad.call('task_list', { task_ids: [id] })).structuredContent; return (r.tasks || r).find((x) => x.id === id); });

test('a done work halted by an escalation reads `halted`, with the lift the real core gives: a plan amend, and no re-assign or fix', async (t) => {
  const { ad, made } = await rig(t, 'escalation/done', async (e, c) => { await M.reviewed(e, { id: c.root }, 'x', 'holds'); });
  const x = await rowOf(ad, made.root);
  assert.strictEqual(x.state, 'done');
  assert.deepStrictEqual([x.blocked_by.for, x.blocked_by.code], ['merge', 'halted'], JSON.stringify(x.blocked_by));
  const text = x.blocked_by.text;
  assert.ok(text.startsWith(`halted by escalation on ${made.root} (done): lifted by plan amend;`), text);
  assert.doesNotMatch(text, /re-assign|fix_from_review|\bonly\b|depends on the exception/);
  assert.ok(Buffer.byteLength(text) < 200, `${Buffer.byteLength(text)} bytes`);
});

test('a done work held by a hold with should-fix findings (E7) reads `halted` with the plan amend or a review as its lifts', async (t) => {
  const { ad, made } = await rig(t, 'E7/done');
  const x = await rowOf(ad, made.root);
  assert.strictEqual(x.state, 'done');
  assert.deepStrictEqual([x.blocked_by.for, x.blocked_by.code], ['merge', 'halted'], JSON.stringify(x.blocked_by));
  assert.ok(x.blocked_by.text.startsWith(`halted by E7 on ${made.root} (done): ${EX.phrase({ kind: 'E7', via: null, state: 'done', merged: false })};`), x.blocked_by.text);
  assert.match(x.blocked_by.text, /lifted by plan amend, or a review;/);
  assert.doesNotMatch(x.blocked_by.text, /re-assign|cancel|fix_from_review|\bonly\b|depends on the exception/);
});

test('a halted E8 reads as its own claimed step in task_list, not as `halted` (the claim is the nearer fact)', async (t) => {
  const { ad, made } = await rig(t, 'E8/open');
  const x = await rowOf(ad, made.root);
  assert.deepStrictEqual([x.blocked_by.for, x.blocked_by.code], ['build', 'step_claimed'], JSON.stringify(x.blocked_by));
});
