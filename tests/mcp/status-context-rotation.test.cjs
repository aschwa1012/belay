'use strict';
// status-context-rotation.test.cjs — a stream that keeps changing early in the list cannot starve the later ones (each call starts where the last
// stopped), and the compaction flag is a parsed system line of subtype compact_boundary, not the words anywhere in the stream.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { sandbox, cleanup } = require('../core/helpers.cjs');
const SC = require('../../src/mcp/status-context.cjs');
const S = require('../../src/cli/agents-scan.cjs');

const L = (o) => `${JSON.stringify(o)}\n`;
const ASST = L({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null });
const put = (d, id, body) => { fs.mkdirSync(`${d}/workers/${id}`, { recursive: true }); fs.writeFileSync(`${d}/workers/${id}/stream.jsonl`, body); };

test('twenty streams changing at every call do not starve the workers after the first sixteen', () => {
  const d = sandbox();
  try {
    const ws = [];
    for (let i = 0; i < 40; i++) { put(d, `r${i}`, ASST); ws.push({ id: `r${i}`, run_id: 'r', substrate: 'claude-code', state: 'running' }); }
    SC.clear();
    const seen = new Set();
    for (let call = 0; call < 6; call++) {
      for (let i = 0; i < 20; i++) fs.appendFileSync(`${d}/workers/r${i}/stream.jsonl`, L({ type: 'user', message: { role: 'user', content: `tick ${call}` }, parent_tool_use_id: null })); // the first twenty change every call
      const spent = { scans: 0, bytes: 0 };
      const out = SC.add({ workers: ws }, d, 'r', { spent });
      assert.ok(spent.scans <= SC.MAX_SCANS);
      out.workers.forEach((w) => { if (w.context_tokens === 505) seen.add(w.id); });
    }
    assert.ok([...seen].some((id) => Number(id.slice(1)) >= 20), 'a worker after the changing ones was read');
    assert.strictEqual(seen.size, 40, 'every worker got a figure within a few calls');
  } finally { cleanup(d); }
});

test('the compaction flag needs a system line of subtype compact_boundary, not the words in a message', () => {
  const d = sandbox();
  try {
    const words = L({ type: 'user', message: { role: 'user', content: 'the string compact_boundary appears in the source of belay' }, parent_tool_use_id: null });
    put(d, 'plain', ASST + words);
    put(d, 'real', ASST + L({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }));
    assert.strictEqual(S.scanTail(`${d}/workers/plain/stream.jsonl`).compacted, false);
    assert.strictEqual(S.scanTail(`${d}/workers/real/stream.jsonl`).compacted, true);
  } finally { cleanup(d); }
});
