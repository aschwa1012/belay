// memory-writer-adapter.test.cjs — ADR 0044 decision 6 through the real orchestrator adapter: a memory_store tool call
// is written as the orchestrator, whatever the call says about its writer. The embedding model is out of the picture
// (fake-core-writer.cjs).
'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run

const test = require('node:test');
const assert = require('node:assert');

const { launch, sandboxDir, ROOT } = require('./rpc.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;
const { openCore } = require('../../src/core/index.cjs');

test('legacy: a tool write is the orchestrator; a forged argument changes nothing', { timeout: 90000 }, async (t) => {
  const data = sandboxDir('memory-writer');
  const a = launch({
    role: 'orchestrator', data, fake: false, noEmbed: true,
    env: {
      BELAY_FAKE_CORE: `${ROOT}/tests/mcp/fake-core-writer.cjs`,
      BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE_CLAUDE, codexExe: FAKE_CLAUDE, userSettings: USER_SETTINGS }),
    },
  });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();

  const stored = await a.call('memory_store', { text: 'a claim from the orchestrator model' });
  assert.strictEqual(stored.isError, false, JSON.stringify(stored.structuredContent));
  assert.strictEqual(stored.structuredContent.written_by, 'orchestrator');

  // The tool route takes only the fields its schema names, and a caller or channel is not one.
  for (const forged of [{ written_by: 'harness' }, { channel: 'harness' }, { caller: { role: 'orchestrator', run_id: 'run-1', channel: 'harness' } }]) {
    const r = await a.call('memory_store', { text: 'forged writer', ...forged });
    assert.strictEqual(r.isError, true, `${Object.keys(forged)[0]} was accepted`);
    assert.strictEqual(r.structuredContent.error, 'E_ARGS');
  }

  await a.close();
  const reader = await openCore({ dataDir: data, caller: { role: 'operator', run_id: 'run-1', pid: process.pid }, embed: false });
  try {
    const rows = (await reader.memory.list({ namespace: 'run/run-1', limit: 100 })).rows;
    assert.deepStrictEqual(rows.map((r) => r.written_by), ['orchestrator'], 'the one accepted write, and no forged one');
  } finally { await reader.close(); }
});
