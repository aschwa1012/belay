'use strict';
require('../helpers/tmp.cjs');
// build-taken-text.test.cjs: what `blocked_by` says of a task a build step already took and no worker holds. A reader sees neither the worker rows nor the operator's kill mark that
// the plan's relaunch step reads (policy-relaunch.cjs due), so the line is the fact alone: it promises nothing about the plan and names no call. The tests tick the executor with a
// restart path after each way a builder can leave the task, and check that the line is true before and after (the plan restarts a dead builder, never one an operator killed).
// Rows as the run manager writes them (policy-matrix-env.cjs): the build step is the executor's own, the builder's end is a worker row.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const BG = require('../../src/run/build-gate.cjs');
const KM = require('../../src/core/kill-mark.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { worker: 'wk' } };
const TOOK = 'a build step took it (done) and no worker holds it now';
const OLD = /orchestrator was woken and decides/;

async function blocked(e, id, { runAlive = true, run: over = {} } = {}) {
  const run = { ...(await e.h.run.get({})).run, ...over };
  const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
  const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run, runAlive });
  return f.blocked.get(id) || null;
}
const restartPath = (e) => async (id) => { await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir }); return { worker_id: id }; };
// A task the build step gave the builder `wk`, whose builder then left it as `how` says: the task is open and unleased where the death released the lease.
async function taken(e, how = {}) {
  await e.worker('wk');
  const t = await e.orch.task.create({ spec: 'built once', acceptance: M.PASS, policy: PLAN });
  for (let i = 0; i < 3; i++) await e.tick();
  assert.equal(M.stepsOf(e).find((s) => s.step === 'build').outcome, 'done', JSON.stringify(M.stepsOf(e)));
  await e.orch.worker.write({ id: 'wk', substrate: 'claude-code', pid: how.pid === undefined ? null : how.pid, state: how.forget ? 'dead' : how.state || 'dead', session_id: 's-wk', last_event_at: Date.now(), worktree: e.dir });
  if (how.forget) await e.op.worker.forget({ worker_id: 'wk' }); // belay worker rm: the row is retired
  if (how.killMark) assert.ok(KM.mark(`${e.dir}/data`, 'wk', how.pid, null));
  await e.poll();
  return t;
}
const open = (row) => row.state === 'open' && (!row.lease || row.lease.released_at != null);

// builder end -> [what the executor does with a restart path, whether the task is still open and unleased afterwards]
const CASES = [
  { name: 'dead', how: { state: 'dead' }, restarted: true },
  { name: 'killed by an operator (dead, with the kill mark)', how: { state: 'dead', pid: 424242, killMark: true }, restarted: false },
  { name: 'stopped', how: { state: 'stopped' } },
  { name: 'retired (forgotten)', how: { forget: true } },
];
for (const c of CASES) {
  test(`builder ${c.name}: the line is true before and after the executor ticks with a restart path, and promises nothing`, async () => {
    const e = await M.env({ label: `taken-${c.name.slice(0, 6)}` });
    try {
      const t = await taken(e, c.how);
      const before = await M.rowOf(e, t.id);
      const lineBefore = await blocked(e, t.id);
      const x = e.exec({ dataDir: `${e.dir}/data`, restartWorker: restartPath(e) });
      for (let i = 0; i < 4; i++) await x.tick();
      await e.poll();
      const after = await M.rowOf(e, t.id);
      const relaunches = M.stepsOf(e).filter((s) => s.step === 'relaunch').map((s) => s.outcome);
      console.log(`OBSERVED ${c.name}: before open=${open(before)} after open=${open(after)} state=${after.state} relaunch=${JSON.stringify(relaunches)}`);
      if (c.restarted !== undefined) assert.deepEqual(relaunches, c.restarted ? ['done'] : [], `the plan's relaunch: ${JSON.stringify(M.stepsOf(e))}`);
      const lineAfter = await blocked(e, t.id);
      for (const [when, row, b] of [['before', before, lineBefore], ['after', after, lineAfter]]) {
        if (!open(row)) { assert.ok(!b || b.code !== 'build_taken', `${c.name} ${when}: a worker holds the task and the line says it is taken: ${b && b.text}`); continue; }
        assert.ok(b && b.code === 'build_taken', `${c.name} ${when}`);
        assert.equal(b.text, TOOK, when);
        assert.doesNotMatch(b.text, /task_assign|restart|relaunch|nothing builds|woken|decides/, 'no promise about the plan and no call');
      }
      if (c.restarted === false) assert.ok(open(after), 'a killed builder is not restarted: the task stays open and unleased, as the line says');
    } finally { await e.close(); }
  });
}

test('dead with no restart path: the relaunch is claimed and skipped, and the line is the same fact before and after', async () => {
  const e = await M.env({ label: 'taken-norestart' });
  try {
    const t = await taken(e);
    assert.equal((await blocked(e, t.id)).text, TOOK);
    for (let i = 0; i < 3; i++) await e.tick();
    assert.equal(M.stepsOf(e).filter((s) => s.step === 'relaunch').map((s) => s.outcome)[0], 'skipped');
    const b = await blocked(e, t.id);
    assert.equal(b.text, TOOK);
    assert.doesNotMatch(b.text, OLD);
  } finally { await e.close(); }
});

test('an ended run: no step runs, so the words say that, and the assign is refused', async () => {
  const e = await M.env({ label: 'taken-ended' });
  try {
    const t = await taken(e);
    await e.worker('wk2');
    await e.orch.run.end({ exit_reason: 'idle' });
    const b = await blocked(e, t.id, { runAlive: false });
    assert.equal(b.text, `${TOOK}; the run has ended, so no step runs`);
    await assert.rejects(e.orch.task.assign({ task_id: t.id, worker_id: 'wk2' }), (x) => x.code === 'E_ARGS' && /already ended/.test(x.message));
  } finally { await e.close(); }
});

test('a paused run: no step runs until it resumes, so the words say that', async () => {
  const e = await M.env({ label: 'taken-paused' });
  try {
    const t = await taken(e);
    const b = await blocked(e, t.id, { run: { paused_at: Date.now(), paused_by: 'operator' } });
    assert.equal(b.text, `${TOOK}; the run is paused, so no step runs until it resumes`);
  } finally { await e.close(); }
});

test('the gate on its own: only the claim and the run state pick the words', () => {
  const x = { id: 't', state: 'open', lease: null };
  const gate = (o, ctx) => BG.buildBlock(x, PLAN, { built: new Map([['t', o]]), byId: new Map(), runId: 'r', ...ctx });
  assert.deepEqual(gate('started', { running: true }), { code: 'build_in_flight', text: 'a build step is giving it to its builder now' });
  assert.equal(gate('started', { running: false }).text, 'a build step started on it and no worker holds it now');
  assert.equal(gate('started', { running: false, paused: true }).text, 'a build step started on it and no worker holds it now; the run is paused, so no step runs until it resumes');
  assert.equal(gate('done', { running: true }).text, TOOK);
  assert.equal(gate('superseded', { running: true }).text, 'a build step took it (superseded) and no worker holds it now');
  assert.equal(gate('done', { running: false, ended: true }).text, `${TOOK}; the run has ended, so no step runs`);
});
