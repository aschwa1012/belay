'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// stopped-by.test.cjs — the worker row says who stopped the worker, in the row of the stop itself. The stopper is named by belay's own code (the caller's `by`, the tool,
// the pipe), never by an argument a model or a client sent; a row that is not a stop carries none. Real run manager, the fake claude.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => p.replace(/\\/g, '/');

async function withWorker(id, f) {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-stopby-')));
  const worktree = fwd(path.join(data, 'wt'));
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore({ runId: 'run-fake', resumeLineText: 'LINE' });
  const m = createRunManager({ core, dataDir: data, runId: 'run-fake', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const rows = () => core.worker.list({}).then((r) => r.workers.filter((w) => w.id === id));
  try {
    await m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: id });
    await m._waitTurn(id, 8000);
    await f(m, rows, core);
  } finally { await m.shutdown(); cleanup(data); }
}
const last = async (rows) => { const r = await rows(); return r[r.length - 1]; };

for (const [by, want] of [['retire', 'retire'], [null, 'unattributed']]) {
  test(`stop ${by === null ? 'with no stopper named' : `by ${by}`}: the stopped row says ${want}`, async () => {
    await withWorker('w1', async (m, rows) => {
      assert.strictEqual((await last(rows)).stopped_by, null, 'a live row carries no stopper');
      await m.stop({ worker_id: 'w1', mode: 'graceful', timeout_ms: 5000, ...(by ? { by } : {}) });
      const row = await last(rows);
      assert.strictEqual(row.state, 'stopped');
      assert.strictEqual(row.stopped_by, want);
    });
  });
}

test('a restart\'s own stop of the old process is recorded as restart, and the relaunched row carries no stopper', async () => {
  await withWorker('w2', async (m, rows, core) => {
    const seen = []; const write = core.worker.write.bind(core.worker);
    core.worker.write = (r) => { seen.push([r.state, r.stopped_by]); return write(r); };
    await m.restart({ worker_id: 'w2', first_turn_timeout_ms: 8000 });
    assert.ok(seen.some(([st, by]) => st === 'stopping' && by === 'restart'), JSON.stringify(seen));
    assert.strictEqual((await last(rows)).stopped_by, null, 'a live row again');
  });
});

test('the idle stop (a guard) is recorded as idle_stop', async () => {
  await withWorker('w3', async (m, rows) => {
    await m.stop({ worker_id: 'w3', mode: 'graceful', timeout_ms: 5000, guard: async () => null });
    assert.strictEqual((await last(rows)).stopped_by, 'idle_stop');
  });
});

test('the orchestrator\'s worker_stop names itself as the stopper whatever `by` its arguments carry; the operator\'s pipe does the same', async () => {
  const fs2 = fs.readFileSync(path.join(__dirname, '../../src/mcp/belay-mcp.cjs'), 'utf8');
  assert.match(fs2, /name === 'worker_stop'\) return r\.stop\(\{ \.\.\.args, by: 'orchestrator' \}\)/, 'the tool route puts its own by after the arguments');
  const ctl = fs.readFileSync(path.join(__dirname, '../../src/run/control.cjs'), 'utf8');
  assert.match(ctl, /fnName === 'stop'\) params\.by = 'operator'/, 'the pipe overwrites any by in the arguments');
});

// belay retires a worker, then a person keeps it down (and the reverse): a deliberate stop replaces belay's own close and is recorded even though the process is gone.
for (const [first, second, want] of [['retire', 'operator', 'operator'], ['idle_stop', 'orchestrator', 'orchestrator'], ['operator', 'retire', 'operator'], ['orchestrator', 'idle_stop', 'orchestrator']]) {
  test(`stopped by ${first}, then ${second}: the row says ${want}`, async () => {
    await withWorker('w9', async (m, rows) => {
      await m.stop({ worker_id: 'w9', mode: 'graceful', timeout_ms: 5000, by: first });
      assert.strictEqual((await last(rows)).stopped_by, first);
      await m.stop({ worker_id: 'w9', mode: 'graceful', timeout_ms: 5000, by: second });
      const row = await last(rows);
      assert.strictEqual(row.state, 'stopped');
      assert.strictEqual(row.stopped_by, want);
    });
  });
}
