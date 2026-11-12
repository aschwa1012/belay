'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// status-context-preview-cursor.test.cjs — a task_create preview reads the context of the workers its plans name without moving the rotation that
// status relies on to reach every stream: with more changing streams than one call scans, the later ones are still reached when previews come between
// the status calls.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SC = require('../../src/mcp/status-context.cjs');
const S = require('../../src/cli/agents-scan.cjs');

const line = (n) => JSON.stringify({ type: 'assistant', message: { id: `m${n}`, role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: n, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null }) + '\n';

async function pendingAfter(rounds, between) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-preview-cursor-')).split('\\').join('/');
  try {
    const workers = Array.from({ length: SC.MAX_SCANS + 4 }, (_, i) => ({ id: `wk-${i}`, run_id: 'r', substrate: 'claude-code', state: 'running' }));
    for (const w of workers) { const f = S.streamPathOf(data, w.id); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, line(1)); }
    SC.clear();
    let pend = [];
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < SC.MAX_SCANS; i++) fs.appendFileSync(S.streamPathOf(data, `wk-${i}`), line(r + 2)); // the first streams keep changing
      await between(data);
      pend = SC.add({ workers }, data, 'r').workers.filter((w) => w.context === 'pending').map((w) => w.id);
    }
    return pend;
  } finally { SC.clear(); fs.rmSync(data, { recursive: true, force: true }); }
}

test('a preview between status calls does not move the rotation: no stream is starved', async () => {
  assert.deepStrictEqual(await pendingAfter(4, () => {}), [], 'status alone reaches every stream');
  assert.ok((await pendingAfter(4, (data) => SC.add({ workers: [] }, data, 'r'))).length > 0, 'control: a read that does move the rotation starves the later streams');
  // what the preview does when its plans name no worker (and when they name one): the keepCursor option leaves the rotation alone
  assert.deepStrictEqual(await pendingAfter(4, (data) => SC.add({ workers: [] }, data, 'r', { keepCursor: true })), []);
});

test('the adapter\'s own task_create preview, driven between status reads, starves no stream', async () => {
  const { createCompose } = require('../../src/mcp/compose.cjs');
  const named = [{ id: 'wk-0', run_id: 'r', substrate: 'claude-code', state: 'running' }];
  const answers = [{ preview: true, tasks: [{ id: 'a', plan: 'x', tree: false }], named_workers: named }, { preview: true, tasks: [{ id: 'a', plan: 'x', tree: false }], named_workers: [] }];
  let n = 0;
  const pend = await pendingAfter(4, async (data) => {
    const c = createCompose({ callCore: async () => answers[n++ % 2], manager: () => null, openManager: () => null, dataDir: data, runId: 'r' });
    const out = await c.create({ preview: true, spec: 's', acceptance: { files_within_owned: true } });
    assert.strictEqual(out.preview, true);
  });
  assert.deepStrictEqual(pend, [], 'previews through the compose layer leave the rotation where status left it');
});
