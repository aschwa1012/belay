'use strict';
require('../helpers/tmp.cjs');
// task_list's blocked_by for a DONE task halted by an E8 (its review or merge step claimed and ended `exception`), through the real adapter (rig as gate-facts-real.test.cjs).
// The words name only acts the core accepts on a done task (no "assign it to a worker ... or cancel it").
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const M = require('../run/policy-matrix-env.cjs');
const C = require('../run/explain-cells.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for the event'); await new Promise((r) => setTimeout(r, 50)); } };

async function rig(t, seed) {
  const e = await M.env({ label: `gate-claimed-done-${seed}`.replace(/\//g, '-') });
  const made = await C.SEEDS[seed].run(e);
  await e.poll();
  const active = e.watcher.active().filter((x) => x.task_id === made.root && !x.lifted).map((x) => x.exception);
  const state = (await M.rowOf(e, made.root)).state;
  const data = `${e.dir}/data`;
  for (const c of e.workers.values()) await c.close();
  await e.op.close();
  await e.orch.shutdownOwner(); await e.orch.close();
  const ad = launch({ role: 'orchestrator', run: M.RUN, data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, e.dir));
  await ad.initialize();
  return { ad, made, active, state };
}
const rowOf = async (ad, id) => until(async () => { const r = (await ad.call('task_list', { task_ids: [id] })).structuredContent; return (r.tasks || r).find((x) => x.id === id); });

// A held work with no tree of its own: the plan's integrate step has nothing to merge.
C.SEEDS['E8-done-integrate'] = { kind: 'E8', run: async (e) => { const { task } = await M.workDone(e, 'g'); await M.reviewed(e, task, 'g', 'holds'); await e.tick(); return { root: task.id, origin: task.id }; } };

for (const seed of ['E8/done-unreviewed', 'E8/done', 'E8-done-integrate']) {
  test(`${seed}: a done task halted by an E8 is not told to assign or cancel`, async (t) => {
    const { ad, made, active, state } = await rig(t, seed);
    const x = await rowOf(ad, made.root);
    assert.strictEqual(x.state, 'done');
    assert.ok(active.includes('E8'), 'an E8 halts it');
    const text = (x.blocked_by && x.blocked_by.text) || '';
    assert.doesNotMatch(text, /assign it to a worker, amend it, or cancel it/, `a done task told to assign or cancel: ${JSON.stringify(x.blocked_by)}`);
    if (seed === 'E8-done-integrate') assert.strictEqual(x.blocked_by.code, 'halted');
  });
}
