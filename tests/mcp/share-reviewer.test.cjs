'use strict';
require('../helpers/tmp.cjs');
// share-reviewer.test.cjs — a plan's review `share` label through the real adapter, as the orchestrator reads it: the preview says which label each task's review
// would use and which reviewer the label already has (with its state and context size), task_create answers the same figures for real (N tasks with one label are
// ONE reviewer), `status` shows which label a worker serves, and a label on a named worker is refused with its reason.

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
const share = (label) => ({ review: { spawn: { agent_type: 'reviewer' }, share: label } });
const item = (id, policy) => ({ id, spec: `piece ${id}`, acceptance: ACC, files_owned: [`${id}.txt`], policy });
const call = async (a, args, tool = 'task_create') => (await a.call(tool, args)).structuredContent;

// A run with the label's reviewer already spawned: its first task `a1` was reviewed by `rev-api` (the claim names it), which has a stream with a context figure.
async function rig(t, { spawned = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-share-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const op = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await op.shutdownOwner(); await op.close();
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  try {
    if (spawned) {
      const a1 = await orch.task.create(item('a1', share('api')));
      await orch.worker.write({ id: 'rev-api', run_id: 'live-1', substrate: 'claude-code', pid: process.pid, state: 'running', agent_type: 'reviewer' });
      fs.mkdirSync(`${data}/workers/rev-api`, { recursive: true });
      fs.writeFileSync(`${data}/workers/rev-api/stream.jsonl`, JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 5 } } }) + '\n');
      const h = orch.harness();
      const claim = await h.policy.claim({ claimant_pid: process.pid, step: 'review', trigger: { table: 'task', id: 'a1', seq: a1.seq }, task_id: 'a1', worker_id: 'rev-api', share: 'api' });
      await h.policy.finish({ seq: claim.row.seq, outcome: 'done', row_ref: 'task:R-a1' }).catch(() => {});
    }
  } finally { await orch.shutdownOwner(); await orch.close(); }
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return { a, dir };
}

test('a preview names each task\'s label, a real create answers the same figures, and N tasks with one label are one reviewer', async (t) => {
  const r = await rig(t);
  const batch = { tasks: [item('a1', share('api')), item('a2', share('api')), item('a3', share('api')), item('b1', share('ui'))] };
  const pre = await call(r.a, { preview: true, ...batch });
  assert.ok(!pre.refused, JSON.stringify(pre.refused));
  assert.deepStrictEqual(pre.tasks.map((x) => x.share), [{ label: 'api', reviewer: null }, { label: 'api', reviewer: null }, { label: 'api', reviewer: null }, { label: 'ui', reviewer: null }]);
  assert.strictEqual(pre.agents.reviewers, 2, 'two labels, two reviewers');
  const real = await call(r.a, batch);
  assert.deepStrictEqual(real.agents, pre.agents, 'the real create and its preview count the same');
});

test('a label whose reviewer exists: the preview shows it with its state and context size, it adds no reviewer, and status says which label it serves', async (t) => {
  const r = await rig(t, { spawned: true });
  const pre = await call(r.a, { preview: true, tasks: [item('a2', share('api')), item('c1', share('db'))] });
  assert.ok(!pre.refused, JSON.stringify(pre.refused));
  assert.deepStrictEqual(pre.tasks.map((x) => x.share), [{ label: 'api', reviewer: 'rev-api' }, { label: 'db', reviewer: null }]);
  assert.strictEqual(pre.agents.reviewers, 1, 'only db is new');
  const w = pre.named_workers.find((x) => x.id === 'rev-api');
  assert.deepStrictEqual([w.found, w.role, w.share, w.state, w.context_tokens], [true, 'review', 'api', 'running', 505]);
  const real = await call(r.a, { tasks: [item('a2', share('api')), item('c1', share('db'))] });
  assert.deepStrictEqual(real.agents, pre.agents);
  const st = await call(r.a, {}, 'status');
  assert.strictEqual(st.workers.find((x) => x.id === 'rev-api').serves, 'api');
});

test('a label on a named worker is refused, with the reason and the remedy', async (t) => {
  const r = await rig(t);
  const bad = await r.a.call('task_create', item('n1', { review: { worker: 'rv', share: 'api' } }));
  assert.strictEqual(bad.isError, true);
  assert.strictEqual(bad.structuredContent.error, 'E_ARGS');
  assert.match(JSON.stringify(bad.structuredContent), /a named worker is shared by naming it/);
});
