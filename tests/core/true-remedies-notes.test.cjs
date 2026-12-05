'use strict';
// A done task's second release when notes reflection is on: the refusal says the hand-back stands, and also names the call that works (the notes alone, with no result).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const { Engine } = core('engine.cjs');

let dir, store, E;
const RUN = 'r-notes-twice';
const orch = callerFor('orchestrator', { run_id: RUN });
const w1 = callerFor('worker', { run_id: RUN, worker_id: 'w1' });
const OFF = 'r-notes-no-reflection';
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
  await call('run.attach', orch, { adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true, notes_reflection: true }) });
  await call('run.attach', orchOff, { adapter_pid: process.pid, project: 'acme', memory_levers: JSON.stringify({ project: 'acme', notes: true, notes_reflection: false }) });
  await call('worker.write', orchOff, { id: 'w2', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-w2', last_event_at: Date.now(), model: 'claude-test-1' });
  await call('worker.write', orch, { id: 'w1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's-w1', last_event_at: Date.now(), model: 'claude-test-1' });
});
after(() => { store.close(); cleanup(dir); });

test('a done task with notes reflection on: a second release with a result is refused and names the notes-only call, which works', async () => {
  const t = await call('task.create', orch, { spec: 'done then release again', acceptance: PASS });
  const a = await call('task.assign', orch, { task_id: t.id, worker_id: 'w1' });
  await call('lease.release', w1, { lease_id: a.new_lease.id, result: { summary: 'first' }, notes: [] });
  assert.strictEqual((await call('task.evaluate', orch, { task_id: t.id, worktree: dir })).state, 'done');
  await assert.rejects(call('lease.release', w1, { lease_id: a.new_lease.id, result: { summary: 'again' }, notes: [note] }), (e) => {
    assert.strictEqual(e.code, 'E_ARGS');
    assert.match(e.message, /is done and its hand-back stands: it cannot be replaced, and a done task cannot be assigned again; to add your notes, call lease_release again with the notes and no result$/);
    return true;
  });
  const added = await call('lease.release', w1, { lease_id: a.new_lease.id, notes: [note] }); // the call the text names
  assert.strictEqual(added.notes[0].state, 'stored');
  assert.deepStrictEqual((await call('task.get', orch, { task_id: t.id })).handoff.result, { summary: 'first' }, 'the hand-back still stands');
});

test('a done task with notes on and reflection off: no notes-only call is offered, and that call is refused', async () => {
  const t = await call('task.create', orchOff, { spec: 'done, no reflection', acceptance: PASS });
  const a = await call('task.assign', orchOff, { task_id: t.id, worker_id: 'w2' });
  await call('lease.release', w2, { lease_id: a.new_lease.id, result: { summary: 'first' }, notes: [] });
  assert.strictEqual((await call('task.evaluate', orchOff, { task_id: t.id, worktree: dir })).state, 'done');
  await assert.rejects(call('lease.release', w2, { lease_id: a.new_lease.id, result: { summary: 'again' }, notes: [note] }), (e) => {
    assert.strictEqual(e.code, 'E_ARGS');
    assert.match(e.message, /a done task cannot be assigned again$/, 'no offer of a call that is refused');
    return true;
  });
  await assert.rejects(call('lease.release', w2, { lease_id: a.new_lease.id, notes: [note] }), (e) => e.code === 'E_ARGS' && /takes notes again only in a run with memory\.notes_reflection/.test(e.message));
});
