'use strict';
// status-context.test.cjs — the orchestrator's status tool carries each worker's tasks done and context in use, and the context is the
// figure `belay agents` shows for the same stream (one source: src/cli/agents-scan.cjs). A read: it writes nothing.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const views = require('../../src/mcp/views.cjs');
const { workerRow } = require('../../src/cli/cmd-agents.cjs');

const L = (o) => `${JSON.stringify(o)}\n`;
const asst = (usage) => L({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage }, parent_tool_use_id: null });
const result = L({ type: 'result', is_error: false, total_cost_usd: 0.5, modelUsage: { 'claude-sonnet-5-5': { costUSD: 0.5, contextWindow: 200000 } } });

function sandboxStore() {
  const d = sandbox();
  const { Engine } = core('engine.cjs'); const { Store } = core('store.cjs');
  const store = new Store(path.join(d, 'memory.db'));
  const E = new Engine({ dataDir: d, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  return { d, store, E, caller: callerFor('orchestrator'), rows: core('rows.cjs') };
}

test('status carries tasks done and the context the agents command shows for the same stream', async () => {
  const { d, store, E, caller, rows } = sandboxStore();
  try {
    await E.handle('worker.write', { caller, id: 'c1', substrate: 'claude-code', pid: process.pid, state: 'running', agent_type: 'coder' });
    await E.handle('worker.write', { caller, id: 'x1', substrate: 'codex', pid: process.pid, state: 'running', agent_type: 'coder' });
    await E.handle('worker.write', { caller, id: 'c2', substrate: 'claude-code', pid: process.pid, state: 'running' });
    const t = Date.now();
    store.tx(() => {
      for (const id of ['d1', 'd2']) {
        rows.append(store, 'task', { id, run_id: caller.run_id, spec: 'x', state: 'done' }, 'test', t);
        rows.append(store, 'lease', { id: `L${id}`, task_id: id, run_id: null, holder: 'c1', holder_role: 'worker', granted_at: t, expires_at: t + 9, ttl_ms: 9, released_at: t + 1, supersedes: null }, 'test', t);
      }
      rows.append(store, 'task', { id: 'open1', run_id: caller.run_id, spec: 'x', state: 'open' }, 'test', t);
      rows.append(store, 'task', { id: 'other-run', run_id: 'run-elsewhere', spec: 'x', state: 'done' }, 'test', t);
      rows.append(store, 'lease', { id: 'Lother', task_id: 'other-run', run_id: null, holder: 'c1', holder_role: 'worker', granted_at: t, expires_at: t + 9, ttl_ms: 9, released_at: t + 1, supersedes: null }, 'test', t);
      rows.append(store, 'lease', { id: 'Lopen1', task_id: 'open1', run_id: null, holder: 'c1', holder_role: 'worker', granted_at: t, expires_at: t + 9, ttl_ms: 9, released_at: null, supersedes: null }, 'test', t);
    });
    const dir = `${d}/workers/c1`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/stream.jsonl`, asst({ input_tokens: 100, cache_read_input_tokens: 20000, cache_creation_input_tokens: 300, output_tokens: 5 }) + result);

    const answer = await E.handle('status.get', { caller });
    const byId = (a) => Object.fromEntries(a.workers.map((w) => [w.id, w]));
    assert.strictEqual(byId(answer).c1.tasks_done, 2, 'two tasks of this run whose newest lease it held are done; the open one and those of other runs are not');
    assert.strictEqual(byId(answer).c2.tasks_done, 0);
    assert.strictEqual(byId(answer).c1.agent_type, 'coder');

    const before = fs.readdirSync(d).sort();
    const v = await views.viewed('status', {}, async () => answer, { dataDir: d });
    const w = byId(v);
    assert.strictEqual(w.c1.context_tokens, 20400);
    assert.strictEqual(w.c1.context_window, 200000);
    assert.strictEqual(w.c1.context_pct, 10.2);
    assert.strictEqual(w.c1.tasks_done, 2);
    assert.ok(!('context_tokens' in w.x1), 'a Codex worker has no parsed context');
    assert.ok(!('context_tokens' in w.c2), 'no stream: no fields, never a guess');
    assert.deepStrictEqual(fs.readdirSync(d).sort(), before, 'reading wrote nothing');

    // The same figure as `belay agents`: workerRow over the same data dir.
    const row = workerRow(rows.current(store, 'worker', 'c1'), new Map(), d, { now: Date.now(), pending: new Set() });
    assert.strictEqual(row.context_tokens, w.c1.context_tokens);
    assert.strictEqual(row.context_window, w.c1.context_window);
    assert.strictEqual(row.context_pct, w.c1.context_pct);
  } finally { store.close(); cleanup(d, { skipInvariants: { rules: ['done_evidence'], reason: 'done rows are planted by hand to count the done tasks of a worker' } }); }
});

test('a call does a bounded amount of work: at most MAX_SCANS streams of at most 256 KB, 25 or 200 workers, cold or warm', async () => {
  const SC = require('../../src/mcp/status-context.cjs');
  const S = require('../../src/cli/agents-scan.cjs');
  const { d, store, E, caller } = sandboxStore();
  try {
    // 25 running workers with 1 MB streams whose own assistant line is old (outside the last 256 KB), and one stopped worker with a figure.
    const fill = L({ type: 'user', message: { role: 'user', content: 'x'.repeat(1000) }, parent_tool_use_id: null }).repeat(1100);
    const old = asst({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1 });
    const answers = [];
    for (let i = 0; i < 25; i++) {
      const id = 'run' + i;
      await E.handle('worker.write', { caller, id, substrate: 'claude-code', pid: process.pid, state: 'running' });
      fs.mkdirSync(d + '/workers/' + id, { recursive: true });
      fs.writeFileSync(d + '/workers/' + id + '/stream.jsonl', old + fill);
    }
    await E.handle('worker.write', { caller, id: 'stop1', substrate: 'claude-code', pid: process.pid, state: 'stopped' });
    fs.mkdirSync(d + '/workers/stop1', { recursive: true });
    fs.writeFileSync(d + '/workers/stop1/stream.jsonl', fill + old.replace('"input_tokens":10', '"input_tokens":77'));
    const status = JSON.parse(JSON.stringify(await E.handle('status.get', { caller })));
    const call = () => { const spent = { scans: 0, bytes: 0 }; const out = SC.add(status, d, caller.run_id, { spent }); return { out, spent }; };
    SC.clear();
    const first = call();
    assert.strictEqual(first.spent.scans, SC.MAX_SCANS, 'a cold call scans at most MAX_SCANS streams');
    assert.ok(first.spent.bytes <= SC.MAX_SCANS * SC.TAIL_BYTES, 'and reads at most 256 KB of each: ' + first.spent.bytes);
    const pending = (r) => r.out.workers.filter((w) => w.context === 'pending').length;
    assert.strictEqual(pending(first), 26 - SC.MAX_SCANS, 'the rest say pending');
    const second = call();
    assert.strictEqual(second.spent.scans, 26 - SC.MAX_SCANS, 'the next call scans the others, from where the cache stops');
    assert.strictEqual(pending(second), 0);
    const warm = call();
    assert.deepStrictEqual([warm.spent.scans, warm.spent.bytes], [0, 0], 'an unchanged list reads nothing: it costs stats');
    const by = Object.fromEntries(warm.out.workers.map((w) => [w.id, w]));
    assert.ok(by.run0.context_note && !('context_tokens' in by.run0), 'an old assistant line outside the window is a note, not a figure, and the miss is cached');
    assert.strictEqual(by.stop1.context_tokens, 1077, 'a stopped worker keeps its last figure, read once');
    // A running worker whose stream grows is read again, at most 256 KB.
    fs.appendFileSync(d + '/workers/run3/stream.jsonl', L({ type: 'user', message: { role: 'user', content: 'y' }, parent_tool_use_id: null }));
    const grown = call();
    assert.deepStrictEqual([grown.spent.scans, grown.spent.bytes <= SC.TAIL_BYTES], [1, true]);
    void S; void answers;
  } finally { store.close(); cleanup(d); }
});
