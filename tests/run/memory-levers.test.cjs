'use strict';
// Not a legacy test: it tests the lever parser and its cache for every lever, legacy ones included.
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-levers.test.cjs — ADR 0041 decision 1: the defaults, the block parser, and leversFor's one cached read.

const { test } = require('node:test');
const assert = require('node:assert');
const { DEFAULTS, parseMemoryBlock, leversFor, isDefault } = require('../../src/run/memory-levers.cjs');

function coreWith(memoryLevers, { fail = 0 } = {}) {
  const calls = { n: 0 };
  return {
    calls,
    run: {
      async get() {
        calls.n += 1;
        if (calls.n <= fail) throw new Error('owner busy');
        return { run: memoryLevers === undefined ? null : { memory_levers: memoryLevers }, epochs: [] };
      },
    },
  };
}

test('DEFAULTS: every lever that does something new is off, redaction is on', () => {
  assert.strictEqual(DEFAULTS.redact, true);
  for (const k of ['capture', 'observations', 'project_writes', 'cost_ledger', 'first_message_index', 'wrapup']) {
    assert.strictEqual(DEFAULTS[k], false, k);
  }
  for (const k of ['knowledge_agent', 'bottle', 'bottle_bytes']) assert.ok(!(k in DEFAULTS), k);
  assert.strictEqual(DEFAULTS.summaries, 'off');
  assert.strictEqual(DEFAULTS.project, null);
  assert.ok(Object.isFrozen(DEFAULTS));
  assert.ok(isDefault(parseMemoryBlock(undefined).value));
  assert.ok(isDefault(parseMemoryBlock(null).value));
  assert.ok(!isDefault({ ...DEFAULTS, wrapup: true }));
});

test('leversFor: defaults when the row has none or there is no row, and one read is cached per manager', async () => {
  assert.deepStrictEqual(await leversFor(coreWith(null), 'r1'), DEFAULTS);
  assert.deepStrictEqual(await leversFor(coreWith(undefined), 'r1'), DEFAULTS);

  const c = coreWith(JSON.stringify({ ...DEFAULTS, capture: true, observations: true }));
  const [a, b] = await Promise.all([leversFor(c, 'r1'), leversFor(c, 'r1')]);
  assert.strictEqual(a.capture, true);
  assert.strictEqual(a, b, 'concurrent callers share one read');
  await leversFor(c, 'r1');
  assert.strictEqual(c.calls.n, 1, 'read once');
  await leversFor(c, 'r2');
  assert.strictEqual(c.calls.n, 2, 'a different run id is its own read');
});

test('leversFor: a partial stored block is filled with defaults, an unreadable one is the defaults, and a failed read is retried', async () => {
  assert.deepStrictEqual(await leversFor(coreWith(JSON.stringify({ capture: true })), 'r'), { ...DEFAULTS, capture: true });
  assert.deepStrictEqual(await leversFor(coreWith('{not json'), 'r'), DEFAULTS);
  assert.deepStrictEqual(await leversFor(coreWith(JSON.stringify({ observations: true })), 'r'), DEFAULTS, 'an invalid stored block is not half applied');
  const flaky = coreWith(JSON.stringify({ wrapup: true }), { fail: 1 });
  await assert.rejects(leversFor(flaky, 'r'), /owner busy/);
  assert.strictEqual((await leversFor(flaky, 'r')).wrapup, true, 'the failure was not cached');
});

test('a stored row that holds the removed knowledge_agent, bottle and bottle_bytes keys, on or off, is read without them and never refused', async () => {
  for (const v of [false, true]) {
    const stored = { ...DEFAULTS, knowledge_agent: v, bottle: v, bottle_bytes: v ? 1 : 65536, capture: true };
    assert.deepStrictEqual(await leversFor(coreWith(JSON.stringify(stored)), 'r'), { ...DEFAULTS, capture: true }, String(v));
  }
  for (const k of ['knowledge_agent', 'bottle']) {
    assert.strictEqual(parseMemoryBlock({ [k]: true }).error.includes(k), true, `a spec or config that sets ${k} on is refused`);
  }
  assert.deepStrictEqual(parseMemoryBlock({ knowledge_agent: false, bottle: false, bottle_bytes: 1 }).ignored, ['knowledge_agent', 'bottle', 'bottle_bytes'], 'off is accepted and named');
  const { resolveRouting } = require('../../src/core/retrieval-routing.cjs');
  assert.doesNotThrow(() => resolveRouting({ levers: { ...DEFAULTS, knowledge_agent: true, bottle: true, bottle_bytes: 65536 }, agentTypes: ['coder'] }), 'a raw stored block reaches the routing resolver');
});

test('leversFor: a runId other than the core\'s own run is refused, not answered with the caller\'s levers', async () => {
  const c = { ...coreWith(JSON.stringify({ capture: true })), caller: { run_id: 'mine' } };
  assert.deepStrictEqual(await leversFor(c, 'mine'), { ...DEFAULTS, capture: true });
  await assert.rejects(leversFor(c, 'other'), /bound to run mine/);
  const d = coreWith(null);
  const got = d.run.get;
  d.run.get = async () => ({ ...(await got()), run: { id: 'someone-else', memory_levers: JSON.stringify({ capture: true }) } });
  await assert.rejects(leversFor(d, 'r1'), /answered for run someone-else/);
});
