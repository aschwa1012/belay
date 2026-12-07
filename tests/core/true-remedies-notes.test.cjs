'use strict';
// A done task's second release in a notes run: the refusal says the hand-back stands and offers no call that is refused (a released lease takes no more notes).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const { Engine } = core('engine.cjs');

let dir, store, E;
const OFF = 'r-notes-twice';
const orchOff = callerFor('orchestrator', { run_id: OFF });
const w2 = callerFor('worker', { run_id: OFF, worker_id: 'w2' });
const call = (method, caller, args = {}) => E.handle(method, { caller, ...args });
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const embed = async () => ({ embedding: new Array(16).fill(0).map((_, i) => (i === 15 ? 1 : 0)), embedding_model: 'fake', embedding_revision: 'r', dim: 16 });
const note = { kind: 'lesson', title: 'the K1 loader skips unlisted fixtures', when: 'add a K1 test fixture', basis: 'observed', evidence: [{ where: 'src/k1.js', saw: 'the unlisted file was never read' }], applies_to: ['src/k1.js'], subjects: ['K1'] };

before(async () => {
  dir = sandbox();
  store = new Store(`${dir}/memory.db`, { stamp: true });
  E = new Engine({ dataDir: dir, store, getEmbedder: async () => ({ embed }), owner: null, establishedBy: 'test' });
  await call('run.attach', orchOff, { adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true }) });
  await call('worker.write', orchOff, { id: 'w2', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-w2', last_event_at: Date.now(), model: 'claude-test-1' });
});
after(() => { store.close(); cleanup(dir); });

test('a done task in a notes run: no notes-only call is offered, and that call is refused', async () => {
  const t = await call('task.create', orchOff, { spec: 'done, then release again', acceptance: PASS });
  const a = await call('task.assign', orchOff, { task_id: t.id, worker_id: 'w2' });
  await call('lease.release', w2, { lease_id: a.new_lease.id, result: { summary: 'first' }, notes: [] });
  assert.strictEqual((await call('task.evaluate', orchOff, { task_id: t.id, worktree: dir })).state, 'done');
  await assert.rejects(call('lease.release', w2, { lease_id: a.new_lease.id, result: { summary: 'again' }, notes: [note] }), (e) => {
    assert.strictEqual(e.code, 'E_ARGS');
    assert.match(e.message, /a done task cannot be assigned again$/, 'no offer of a call that is refused');
    return true;
  });
  await assert.rejects(call('lease.release', w2, { lease_id: a.new_lease.id, notes: [note] }), (e) => e.code === 'E_ARGS' && /already released/.test(e.message));
});
