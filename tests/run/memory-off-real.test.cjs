'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-off-real.test.cjs — memory-off-identity.test.cjs on the real store. One scripted worker turn pair runs through
// the run manager with the default levers, against the real core on the harness view: the turns leave no memory row and
// no memory event behind. The only stand-in is a fixed vector on each store, so no embedding model is needed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');

test('levers off on the real store: a turn pair leaves no memory row and no memory event', { timeout: 60000 }, async () => {
  const dir = sandbox();
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  const saved = process.env.FAKE_TOOL_USES;
  process.env.FAKE_TOOL_USES = '0';
  try {
    await core.run.attach({ adapter_pid: process.pid });
    const h = core.harness();
    // the base path stores with the embedder; this fixed vector is the only difference from it
    const view = Object.create(h, { memory: { value: { ...h.memory, store: (a) => h.memory.store({ ...a, embedding: [1, 0], embedding_model: 'fixed', dim: 2 }) } } });
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const m = createRunManager({ core: view, dataDir: dir, runId: 'test-run', memoryLevers: { ...require('../../src/run/memory-levers.cjs').DEFAULTS }, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    try {
      await m.spawn({ substrate: 'claude-code', worktree: wt.split(path.sep).join('/'), prompt: 'one', worker_id: 'w1' });
      await m._waitTurn('w1', 8000);
      await m.message({ worker_id: 'w1', text: 'two' });
      await m._waitTurn('w1', 8000);
    } finally { try { await m.shutdown(); } catch { /* best effort */ } } // awaits every turn's queued work
    const rows = (await core.memory.list({ namespace: 'run/test-run', view: 'full', order: 'oldest', limit: 50 })).rows;
    assert.deepStrictEqual(rows, [], 'no turn row, no observation: nothing is stored for a turn');
    assert.deepStrictEqual((await core.memory.events({})).events, [], 'no memory_event with every lever off');
  } finally {
    if (saved === undefined) delete process.env.FAKE_TOOL_USES; else process.env.FAKE_TOOL_USES = saved;
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close();
    cleanup(dir);
  }
});
