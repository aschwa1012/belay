'use strict';
require('../helpers/tmp.cjs');
// made-review.test.cjs — a review the orchestrator makes with a review step of its own, through the real adapter as the orchestrator reads it: task_create takes the
// plan on a review task and counts its spawned reviewer once, refuses a review that could never start (with the reason and the way out), and task_list says at once
// what a review waits for, or that nothing will hand it out.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const ACC = { files_within_owned: true };
const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const REST = { fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (id, deps, policy) => ({ id, spec: `piece ${id}`, acceptance: ACC, files_owned: [`${id}.txt`], depends_on: deps, policy });
const built = (id, deps) => work(id, deps, { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, ...REST });
const rv = (id, deps, review) => ({ id, spec: `judge ${deps.join(' and ')}`, acceptance: { verdict: true }, depends_on: deps, ...(review ? { policy: { review } } : {}) });
const call = async (a, args, tool = 'task_create') => (await a.call(tool, args)).structuredContent;

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-made-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const op = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await op.shutdownOwner(); await op.close();
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return a;
}

test('a review task takes a review step of its own; its spawned reviewer is counted once, and the works it covers add none of their own', async (t) => {
  const a = await rig(t);
  const plain = { tasks: [work('a', [], { build: { worker: 'w1' }, review: { spawn: { agent_type: 'reviewer' } }, ...REST }), work('b', [], { build: { worker: 'w1' }, review: { spawn: { agent_type: 'reviewer' } }, ...REST })] };
  const before = await call(a, { preview: true, ...plain });
  assert.ok(!before.refused, JSON.stringify(before.refused));
  assert.strictEqual(before.agents.reviewers, 2, 'two plans, two reviewers');
  const batch = { tasks: [...plain.tasks, rv('r', ['a', 'b'], { spawn: { agent_type: 'reviewer' } })] };
  const pre = await call(a, { preview: true, ...batch });
  assert.ok(!pre.refused, JSON.stringify(pre.refused));
  assert.strictEqual(pre.agents.reviewers, 1, 'one review over both: one reviewer');
  const real = await call(a, batch);
  assert.deepStrictEqual(real.agents, pre.agents, 'the real create and its preview count the same');
});

test('a review that could never start is refused at creation with the reason and the way out; nothing is written', async (t) => {
  const a = await rig(t);
  const made = await a.call('task_create', { tasks: [built('a', []), built('b', ['a'])] });
  assert.ok(!made.isError, JSON.stringify(made.structuredContent));
  const bad = await a.call('task_create', rv('r', ['a', 'b'], { worker: 'rv' }));
  assert.strictEqual(bad.isError, true);
  assert.strictEqual(bad.structuredContent.error, 'E_ARGS');
  const text = JSON.stringify(bad.structuredContent);
  assert.match(text, /review_waits_for_merge/);
  assert.match(text, /could never start/);
  assert.match(text, /Make one review of each/);
  const list = await call(a, {}, 'task_list');
  assert.ok(!list.tasks.some((x) => x.id === 'r'), 'nothing was written');
  const ok = await a.call('task_create', rv('r1', ['a'], { worker: 'rv' }));
  assert.ok(!ok.isError, 'a review of one task is allowed');
});

test('task_list says what a made review waits for', async (t) => {
  const a = await rig(t);
  await a.call('task_create', { tasks: [work('a', [], { build: null, review: null }), work('b', [], { build: null, review: null })] });
  await a.call('task_create', rv('driven', ['a', 'b'], { worker: 'rv' }));
  const list = await call(a, {}, 'task_list');
  const row = list.tasks.find((x) => x.id === 'driven');
  assert.ok(row, 'listed');
  assert.strictEqual(row.blocked_by && row.blocked_by.code, 'dep_not_done', JSON.stringify(row));
});
