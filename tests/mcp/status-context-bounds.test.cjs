'use strict';
// status-context-bounds.test.cjs — what the orchestrator status reads of the streams is bounded: this run's workers only, a stopped one included,
// a compaction flagged, and a read budget per call that keeps one call small however many workers there are (a cold call reads at most
// READ_BUDGET bytes; the rest are told apart as skipped and finish from the cache over the next calls).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const SC = require('../../src/mcp/status-context.cjs');

const L = (o) => `${JSON.stringify(o)}\n`;
const ASST = L({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null });

function sandboxStore() {
  const d = sandbox();
  const { Engine } = core('engine.cjs'); const { Store } = core('store.cjs');
  const store = new Store(path.join(d, 'memory.db'));
  const E = new Engine({ dataDir: d, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  return { d, store, E, caller: callerFor('orchestrator') };
}

const put = (d, id, body) => { fs.mkdirSync(`${d}/workers/${id}`, { recursive: true }); fs.writeFileSync(`${d}/workers/${id}/stream.jsonl`, body); };

test('this run only, a stopped worker read, a compaction flagged', async () => {
  const { d, store, E, caller } = sandboxStore();
  try {
    const mk = async (id, body, state = 'running') => { await E.handle('worker.write', { caller, id, substrate: 'claude-code', pid: process.pid, state }); put(d, id, body); };
    await mk('mine', ASST);
    await mk('stopped1', ASST, 'stopped');
    await mk('compacted', ASST + L({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }));
    const status = JSON.parse(JSON.stringify(await E.handle('status.get', { caller })));
    status.workers.push({ id: 'foreign', run_id: 'run-elsewhere', substrate: 'claude-code', state: 'running' });
    put(d, 'foreign', ASST);
    const by = Object.fromEntries(SC.add(status, d, caller.run_id).workers.map((w) => [w.id, w]));
    assert.strictEqual(by.mine.context_tokens, 505);
    assert.strictEqual(by.stopped1.context_tokens, 505, 'a stopped worker of this run is read');
    assert.ok(!('context_tokens' in by.foreign), 'another run is not read');
    assert.strictEqual(by.compacted.context_stale, 'compaction');
    assert.ok(!('context_stale' in by.mine));
  } finally { store.close(); cleanup(d); }
});

test('200 workers: one call scans at most MAX_SCANS, the next calls finish the list, and an unchanged list reads nothing', async () => {
  const { d, store, caller } = sandboxStore();
  try {
    const body = ASST + L({ type: 'user', message: { role: 'user', content: 'x'.repeat(2000) }, parent_tool_use_id: null });
    const many = [];
    for (let i = 0; i < 200; i++) { put(d, 'm' + i, body); many.push({ id: 'm' + i, run_id: caller.run_id, substrate: 'claude-code', state: 'running' }); }
    SC.clear();
    const view = { workers: many };
    const run = () => { const spent = { scans: 0, bytes: 0 }; const out = SC.add(view, d, caller.run_id, { spent }); return { out, spent }; };
    const first = run();
    assert.strictEqual(first.spent.scans, SC.MAX_SCANS);
    assert.strictEqual(first.out.workers.filter((w) => w.context === 'pending').length, 200 - SC.MAX_SCANS);
    let calls = 1, last = first;
    while (last.out.workers.some((w) => w.context === 'pending') && calls < 50) { last = run(); calls++; assert.ok(last.spent.scans <= SC.MAX_SCANS); }
    assert.strictEqual(calls, Math.ceil(200 / SC.MAX_SCANS), 'the list finishes in ' + calls + ' calls');
    assert.ok(last.out.workers.every((w) => w.context_tokens === 505));
    const warm = run();
    assert.deepStrictEqual([warm.spent.scans, warm.spent.bytes], [0, 0], '200 unchanged streams: 200 stats, no read');
  } finally { store.close(); cleanup(d); }
});
