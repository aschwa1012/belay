'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// receipts-surface.test.cjs — `belay receipts` prints one compact line for a worker row that has a `surface` record, and --json
// carries the whole object; a worker with none gets neither.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const { openCore } = require('../../src/core/index.cjs');
const SR = require('../../src/core/surface-record.cjs');
const { ROOT, CLI, sandbox, cleanup } = require('./stop-helpers.cjs');

const receipts = (dataDir, json) => spawnSync(process.execPath, [CLI, 'receipts', 'run-sr', '--data', dataDir, ...(json ? ['--json'] : [])], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });

test('a long run of text with no place to break is printed whole over several lines, no character twice', async () => {
  const dir = sandbox(), dataDir = `${dir}/.belay`;
  const long = Array.from({ length: 35 }, (_, i) => `n${String(i).padStart(3, '0')}`).join('');
  try {
    const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-sr', pid: process.pid } });
    try { await core.run.attach({ adapter_pid: process.pid }); core.owner.engine.store.p("INSERT INTO integration(id, run_id, state, into_branch, checks, written_at, written_by) VALUES ('i1', 'run-sr', 'evaluated', 'b', ?, 1, 'orchestrator')").run(JSON.stringify([{ source: 'integrate', argv: ['node', long] }])); } finally { await core.shutdownOwner(); await core.close(); }
    const { stdout } = receipts(dataDir, false);
    assert.ok(stdout.replace(/\n {4}/g, '').includes(long), stdout);
  } finally { cleanup(dir); }
});

test('receipts shows the surface line and --json the whole object, only for a worker that has one', async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`;
  const surface = SR.build({ tools: ['Read', 'Bash', 'mcp__belay__a'], mcp_servers: [{ name: 'belay', status: 'connected' }], plugins: [{ name: 'p', source: 'p@x', path: 'C:/u/p' }], extra: { skills: ['s'], agents: [], slash_commands: ['c'], messaging: true } }, { settingSources: [], denied: [], exclusions: [], userSettingsFile: null });
  surface.first_call_tokens = 8562;
  try {
    const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-sr', pid: process.pid } });
    try {
      await core.run.attach({ adapter_pid: process.pid });
      await core.worker.write({ id: 'w1', substrate: 'claude-code', pid: process.pid, state: 'running', started_at: Date.now() - 1000, surface });
      await core.worker.write({ id: 'w2', substrate: 'claude-code', pid: process.pid, state: 'running', started_at: Date.now() - 1000 });
    } finally { await core.shutdownOwner(); await core.close(); }
    const text = receipts(dataDir, false);
    assert.strictEqual(text.status, 0, text.stderr);
    const lines = text.stdout.split('\n').filter((l) => l.includes('surface:'));
    assert.strictEqual(lines.length, 1, 'one surface line, for w1 only');
    assert.ok(lines[0].includes('3 tools') && lines[0].includes('8562 tokens'), lines[0]);
    const j = JSON.parse(receipts(dataDir, true).stdout);
    const by = Object.fromEntries(j.workers.map((w) => [w.id, w]));
    assert.deepStrictEqual(by.w1.surface, surface);
    assert.ok(!('surface' in by.w2));
    assert.ok(!JSON.stringify(by.w1.surface).includes('C:/u/p'), 'a plugin path is not kept');
  } finally { cleanup(dir); }
});
