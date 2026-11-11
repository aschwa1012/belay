'use strict';
require('../helpers/tmp.cjs');
// operator-pause-holds.test.cjs — a task whose worker the OPERATOR paused stays with that worker. The orchestrator cannot give it to another
// worker (task.assign, check_only included, which is what a spawn onto the task runs); the operator can; a worker the orchestrator paused
// itself, or that a run pause parked, is unaffected. And the operator's `pause` on the orchestrator's park takes it over.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { makeRepo, guarded } = require('../core/worktree-helpers.cjs');
const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');
const { env, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const toolsFor = (e, m) => createPauseTools({ manager: async () => m, caller: { role: 'orchestrator', pid: 4242 }, callCore: async (d, a) => { if (d === 'task.get') return e.orch.task.get(a); if (d === 'worker.get') return e.orch.worker.get(a); if (d === 'run.get') return { run: { id: 'r', paused_at: null, ended_at: null } }; throw new Error(d); } });

async function building(e) {
  const repo = makeRepo(e.dir);
  const t = await e.orch.task.create({ spec: 'write c.txt', acceptance: PASS, policy: PLAN });
  await e.op.task.worktreeCreate({ task_id: t.id, repo });
  const m = e.manager();
  const { wired, stepRows } = require('./policy-review-env.cjs');
  const x = wired(e, m);
  await x.tick();
  const [step] = stepRows(e);
  await m._waitTurn(step.worker_id, 10000);
  const wt = (await e.orch.task.get({ task_id: t.id })).worktree.path;
  await e.worker('b2', wt);
  return { t, m, id: step.worker_id };
}
const refused = (p) => p.then((x) => ({ unexpected: x }), (e) => ({ code: e.code, message: e.message, detail: e.detail }));

test('an operator-paused worker keeps its task: the orchestrator\'s assign (and its check) to another worker is refused, naming the worker and belay resume; the operator may still assign', async () => {
  const e = await env('opholds');
  try {
    const { t, m, id } = await building(e);
    await m.pause({ worker_id: id, by: 'operator:77' });
    for (const checkOnly of [false, true]) {
      const r = await refused(e.orch.task.assign({ task_id: t.id, worker_id: 'b2', ...(checkOnly ? { check_only: true } : {}) }));
      assert.strictEqual(r.code, 'E_OPERATOR_HOLDS', JSON.stringify(r));
      assert.match(r.message, new RegExp(`the operator paused worker ${id} \\(operator:77\\), so task ${t.id} stays with it.*belay resume ${id}`));
      assert.deepStrictEqual([r.detail.holder, r.detail.resumable_by], [id, 'operator']);
    }
    assert.strictEqual((await e.orch.task.get({ task_id: t.id })).lease.holder, id, 'the task stayed with its worker');
    assert.strictEqual((await e.op.task.assign({ task_id: t.id, worker_id: 'b2' })).new_lease.holder, 'b2', 'the operator can still do anything');
  } finally { await e.close(); }
});

test('a worker the orchestrator paused, a run pause\'s park, and the same worker named again are not covered', async () => {
  const e = await env('opholds-not');
  try {
    const { t, m, id } = await building(e);
    const tools = toolsFor(e, m);
    await tools.pause({ worker_id: id }); // the orchestrator's own pause
    assert.strictEqual((await e.orch.task.assign({ task_id: t.id, worker_id: 'b2', check_only: true })).assignable, true, 'the orchestrator may reassign its own paused worker\'s task');
    await m.resume({ worker_id: id, by: 'orchestrator:4242' });
    await m.pause({ worker_id: id, by: 'operator:77 [budget (run $5.00)]' }); // a run pause\'s park: the run gate holds the run, no new rule here
    assert.strictEqual((await e.orch.task.assign({ task_id: t.id, worker_id: 'b2', check_only: true })).assignable, true);
    await m.resume({ worker_id: id, by: 'operator:77' });
    await m.pause({ worker_id: id, by: 'operator:77' });
    assert.strictEqual((await e.orch.task.assign({ task_id: t.id, worker_id: id, check_only: true })).assignable, true, 'naming the holder itself is not a replacement');
  } finally { await e.close(); }
});

test('the operator\'s pause on a worker the orchestrator parked takes it over: the record and the row say operator, and the orchestrator can no longer resume, stop or replace it', async () => {
  const e = await env('opholds-takeover');
  try {
    const { t: task, m, id } = await building(e);
    const tools = toolsFor(e, m);
    assert.strictEqual((await tools.pause({ worker_id: id })).paused_by, 'orchestrator:4242');
    const a = await m.pause({ worker_id: id, by: 'operator:88' });
    assert.deepStrictEqual([a.already, a.paused_by, a.taken_over_from], [true, 'operator:88', 'orchestrator:4242']);
    assert.strictEqual((await e.orch.worker.get({ worker_id: id })).paused_by, 'operator:88', 'the row agrees');
    assert.strictEqual((await refused(tools.resume({ worker_id: id }))).code, 'E_PAUSED');
    assert.strictEqual((await refused(tools.guardStop(id))).code, 'E_PAUSED');
    assert.strictEqual((await refused(e.orch.task.assign({ task_id: task.id, worker_id: 'b2' }))).code, 'E_OPERATOR_HOLDS');
    const again = await m.pause({ worker_id: id, by: 'operator:88' });
    assert.strictEqual(again.taken_over_from, undefined, 'a repeat changes nothing');
    assert.strictEqual((await m.resume({ worker_id: id, by: 'operator:88' })).resumed, true, 'the operator resumes it');
  } finally { await e.close(); }

});

test('cancel and re-create cannot move the work: the orchestrator\'s cancel of an operator-paused worker\'s task is refused; the operator\'s cancel, and the cancel of an orchestrator-paused worker\'s task, are not', async () => {
  const e = await env('opholds-cancel');
  try {
    const { t, m, id } = await building(e);
    await m.pause({ worker_id: id, by: 'operator:77' });
    const r = await refused(e.orch.task.cancel({ task_id: t.id }));
    assert.strictEqual(r.code, 'E_OPERATOR_HOLDS', JSON.stringify(r));
    assert.match(r.message, new RegExp(`the operator paused worker ${id} \\(operator:77\\), so task ${t.id} stays with it: the orchestrator cannot cancel it.*belay resume ${id}`));
    assert.notStrictEqual((await e.orch.task.get({ task_id: t.id })).state, 'cancelled', 'nothing was cancelled');
    assert.strictEqual((await e.op.task.cancel({ task_id: t.id })).task.state, 'cancelled', 'the operator can still cancel');
  } finally { await e.close(); }
});

test('an orchestrator-paused worker\'s task can be cancelled by the orchestrator as before', async () => {
  const e = await env('opholds-cancel-own');
  try {
    const { t, m, id } = await building(e);
    await toolsFor(e, m).pause({ worker_id: id });
    assert.strictEqual((await e.orch.task.cancel({ task_id: t.id })).task.state, 'cancelled');
  } finally { await e.close(); }
});
