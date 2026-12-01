'use strict';
require('../helpers/tmp.cjs'); // the suite's temp isolation, first
// worker_wait is retired. The orchestrator ends its turn and waits by the wake; a wake carries each result, death, exception and digest, and
// `status` (with steps_since for plan steps) and `task_list` are the check. The tool is not listed, and a call is refused with that remedy.
// The run manager keeps its own per-worker wait (manager.wait) as an internal method; the tests of it live with wait.cjs.

const test = require('node:test');
const assert = require('node:assert');

const { launch, sandboxDir } = require('./rpc.cjs');
const tools = require('../../src/mcp/tools.cjs');

test('the orchestrator no longer lists worker_wait', async (t) => {
  const a = launch({ role: 'orchestrator', data: `${sandboxDir('wait-o')}/store` });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  const names = (await a.list()).map((x) => x.name);
  assert.equal(names.length, tools.toolsFor('orchestrator').length); // pinned in schema-budget.test.cjs
  assert.ok(!names.includes('worker_wait'), names.join(','));
  assert.ok(names.includes('worker_spawn') && names.includes('status') && names.includes('task_list'), 'the tools that replace it stay');
});

test('a call to worker_wait is refused, and the refusal names the remedy: the wake, status and task_list', async (t) => {
  const a = launch({ role: 'orchestrator', data: `${sandboxDir('wait-call')}/store` });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  for (const args of [{}, { worker_ids: ['w1'], timeout_ms: 5000 }]) {
    const r = await a.call('worker_wait', args);
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'E_ROLE');
    const m = r.structuredContent.message;
    assert.match(m, /^worker_wait is no longer offered to the orchestrator: end your turn/);
    assert.match(m, /a wake carries each result, death, exception and digest/);
    assert.match(m, /status \(with steps_since for plan steps\) and task_list are the check/);
  }
});

test('a worker cannot call it either, and the refusal names the role it once belonged to', async (t) => {
  const w = launch({ role: 'worker', workerId: 'wk-1', data: `${sandboxDir('wait-w')}/store` });
  t.after(async () => { await w.close(); w.kill(); });
  await w.initialize();
  const names = (await w.list()).map((x) => x.name);
  assert.equal(names.length, 9); // ADR 0010 amendment 14: lease_renew, checkpoint_write, status and memory_stats are off a worker's listing
  assert.ok(!names.includes('worker_wait'));
  const r = await w.call('worker_wait', {});
  assert.equal(r.isError, true);
  assert.match(r.structuredContent.message, /orchestrator/, 'the refusal names the role it belongs to');
});

test('--experimental-worker-wait is still accepted, and changes nothing', async (t) => {
  // It gated a wait tool in an earlier probe. Older probe drivers still pass it, so it stays accepted and inert rather than
  // becoming an unknown-argument exit that would make those receipts unreproducible.
  const a = launch({ role: 'orchestrator', data: `${sandboxDir('wait-flag')}/store`, extra: ['--experimental-worker-wait'] });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  const names = (await a.list()).map((x) => x.name);
  assert.equal(names.length, tools.toolsFor('orchestrator').length);
  assert.ok(!names.includes('worker_wait'));
});

test('the listing is inside the budget without it, and the name stays in the retired list', () => {
  const bytes = tools.listingBytes('orchestrator');
  const budget = tools.BUDGET.orchestrator;
  console.log(`orchestrator ${tools.toolsFor('orchestrator').length} tools, ${bytes} bytes, budget ${budget}, headroom ${budget - bytes}`);
  assert.ok(bytes <= budget, `${bytes} bytes is over the ${budget} byte budget`);
  assert.ok(tools.ORCHESTRATOR_RETIRED.includes('worker_wait'));
  assert.equal(tools.allows('orchestrator', 'worker_wait'), false);
  assert.ok(!tools.toolsFor('orchestrator', { permissions: true, knowledge: true, notes: true, queries: true }).some((x) => x.name === 'worker_wait'), 'in no variant of the listing');
});
