'use strict';
require('../helpers/tmp.cjs');
// worker-task-list-real.test.cjs — a worker's task_list through the real adapter over a real store: its own run only, the task it holds whole, the others
// short, and a review that belay has not evaluated without its findings.

const test = require('node:test');
const assert = require('node:assert');
const { launch, sandboxDir } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = require('node:path').join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const SPEC ='Add the retry module to lib with its tests, and keep the public API unchanged. '.repeat(20);

test('a worker lists its run: its own task whole, the others short, an unevaluated review without its findings', async (t) => {
  const data = sandboxDir('worker-list');
  const cores = [];
  const as = async (role, over) => { const c = await openCore({ dataDir: data, caller: callerFor(role, over), embed: false }); cores.push(c); return c; };
  let ad = null;
  t.after(async () => {
    if (ad) await ad.close();
    for (const c of cores.reverse()) { try { await c.shutdownOwner(); } catch { /* best effort */ } try { await c.close(); } catch { /* best effort */ } }
    await teardown(ad, data);
  });
  const old = await as('orchestrator', { run_id: 'old' });
  await old.run.attach({ adapter_pid: process.pid });
  await old.task.create({ id: 'old-task', spec: SPEC });
  const orch = await as('orchestrator', { run_id: 'now' });
  await orch.run.attach({ adapter_pid: process.pid });
  for (const id of ['w1', 'rv']) await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running' });
  await orch.task.create({ id: 'mine', spec: SPEC, acceptance: { commands: [{ argv: ['node', '--version'] }] } });
  await orch.task.create({ id: 'other', spec: SPEC });
  await orch.task.create({ id: 'review', spec: 'judge', acceptance: { verdict: true } });
  await orch.task.assign({ task_id: 'mine', worker_id: 'w1' });
  const lease = (await orch.task.assign({ task_id: 'review', worker_id: 'rv' })).new_lease.id;
  const rv = await as('worker', { run_id: 'now', worker_id: 'rv' });
  await rv.lease.release({ lease_id: lease, result: { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', title: 'the-finding' }] } });

  ad = launch({ role: 'worker', run: 'now', workerId: 'w1', data, fake: false, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  await ad.initialize();
  const list = async (args) => (await ad.call('task_list', args)).structuredContent;

  const all = await list({});
  const by = Object.fromEntries(all.tasks.map((x) => [x.id, x]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['mine', 'other', 'review'], 'its own run only');
  assert.ok(by.mine.yours === true && by.mine.spec === SPEC && by.mine.acceptance && by.mine.lease.holder === 'w1');
  assert.ok(!('spec' in by.other) && by.other.spec_head);

  const asked = await list({ task_ids: ['review', 'other', 'old-task', 'no-task'] });
  for (const id of ['other', 'old-task']) assert.strictEqual(asked.tasks.find((x) => x.id === id).spec, SPEC, `${id}: by id a task of any run is whole`);
  assert.deepStrictEqual(asked.not_found, ['no-task']);
  assert.match(asked.tasks.find((x) => x.id === 'review').waiting, /not evaluated/);
  assert.ok(!JSON.stringify([all, asked]).includes('the-finding'));

  await orch.task.evaluate({ task_id: 'review', worktree: data });
  assert.ok(JSON.stringify(await list({ task_ids: ['review'] })).includes('the-finding'), 'once evaluated it is shown');
});
